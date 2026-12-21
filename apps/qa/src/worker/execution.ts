import {
  SecretRedactor,
  loadProviderRegistry,
  type ProviderRegistry,
  type CredentialResolver,
  type ExecutionPlan,
  type Executor,
  type Lease,
  type StageHandle,
} from "@corvo/qa-engine";
import { createEngine, type EngineOptions } from "../engine";
import type { CloudRunIdentity } from "../adapters/secret-manager-credential-resolver";
import { DbLeasePool, type ResourceResolver } from "../adapters/db-lease-pool";
import type { EventObjects } from "../db/event-chunks";
import { PgArtifactCatalog } from "../adapters/gcs/pg-catalog";
import type { ArtifactCatalog } from "../adapters/gcs/artifact-store";
import { JobExecutionError } from "./execution-error";
import { PgClassificationStore } from "../adapters/pg-classification-store";
import { buildResultTrace, resultCaseId } from "../result-trace";
import { jobRunStore } from "./store";
import { captureExecutionSnapshot, sourceVersions } from "../execution-snapshot";
import { lockJob, type JobClaim, type JobOutcome, type PgJobQueue } from "./queue";

export interface WorkerExecution {
  queue: PgJobQueue;
  providers?: ProviderRegistry;
  objects: EventObjects;
  resolveResource: ResourceResolver;
  credentials: (
    identity: CloudRunIdentity & { projectId: string },
    redactor: SecretRedactor
  ) => CredentialResolver;
  prepare: (
    job: JobClaim,
    signal: AbortSignal
  ) => Promise<{
    plan: ExecutionPlan;
    options: Omit<
      EngineOptions,
      | "runId"
      | "runStore"
      | "leases"
      | "credentials"
      | "retries"
      | "redactor"
      | "principalId"
      | "onCleanup"
    > & { executor: Executor };
    verifyRevision: () => Promise<string | null>;
  }>;
  publish: (
    job: JobClaim,
    root: string,
    redactor: SecretRedactor,
    catalog: ArtifactCatalog
  ) => Promise<void>;
}
export function createJobExecution(deps: WorkerExecution) {
  let registry: Promise<ProviderRegistry> | undefined;
  return async (job: JobClaim, signal: AbortSignal): Promise<JobOutcome> => {
    const releases = new Map<string, Lease>();
    const acquired = new Set<string>();
    let pendingAcquisitions = 0;
    const stages = new Set<StageHandle>();
    let uncertainProvision = false;
    let leases: DbLeasePool | undefined;
    let engineStarted = false;
    let engineCleanupConfirmed = false;
    async function releaseConfirmed() {
      if (
        uncertainProvision ||
        stages.size ||
        pendingAcquisitions ||
        releases.size !== acquired.size ||
        (engineStarted && !engineCleanupConfirmed)
      )
        return false;
      for (const lease of releases.values()) await leases!.release(lease);
      return true;
    }
    try {
      signal.throwIfAborted();
      const prepared = await deps.prepare(job, signal);
      if (prepared.plan.key !== job.flow)
        throw new Error("Worker flow does not match the submitted flow");
      const target = job.target ?? job.request.target;
      const { plan, options } = prepared;
      const placement = options.placement ?? "local-host";
      const resultInput = {
        projectId: job.projectId,
        flow: plan.key,
        plan,
        context: job.request.runContext,
        attemptId: job.runId,
        retryOf: job.retryOf ?? undefined,
        batchId: job.batchId,
        caseRevision: options.flowRevision,
        target,
        commit: job.request.commit,
        parameters: {
          runtime: job.request.runtime,
          modelAccess: job.request.modelAccess,
          placement,
          agentAt: options.agentAt,
          headed: options.stage?.headed,
          level: options.level,
          replay: options.replay === "off" ? ("off" as const) : ("enabled" as const),
        },
        environment: { suite: plan.acceptance?.revision, node: process.version },
      };
      if (plan.acceptance || plan.traceability?.caseId)
        await deps.queue.recordPreparedTrace(
          job,
          buildResultTrace({ ...resultInput, started: false })
        );
      const providers = deps.providers ?? (await (registry ??= loadProviderRegistry()));
      const page = options.stage?.page;
      for (const reference of plan.providers ?? []) {
        providers.module(reference);
        providers.resolve(reference.kind, reference.id, target, placement);
        if (reference.provider === "open-qa") continue;
        if (reference.kind === "access") {
          if (page?.accessHeaders?.origin !== new URL(options.target.url).origin)
            throw new Error(
              `Worker access policy ${reference.id} requires headers bound to its target`
            );
        } else if (!page || page.target === "prod") {
          throw new Error(
            `Worker capability ${reference.id} requires a non-production page policy`
          );
        }
      }
      for (const view of Object.values(plan.views)) {
        const reference = providers.resolve("surface", view.surface, target, placement);
        if (
          reference.provider !== "open-qa" &&
          !plan.providers?.some((item) => item.kind === "surface" && item.id === view.surface)
        )
          throw new Error(
            `Worker plan is missing its surface provider reference for ${view.surface}`
          );
      }
      for (const lane of plan.lanes)
        for (const tool of lane.spec.tools ?? []) {
          const reference = providers.resolve("tool", tool, target, placement);
          if (
            reference.provider !== "open-qa" &&
            !plan.providers?.some((item) => item.kind === "tool" && item.id === tool)
          )
            throw new Error(`Worker plan is missing its tool provider reference for ${tool}`);
        }
      const revision = await prepared.verifyRevision();
      if (!revision || (job.commit && job.commit !== revision))
        throw new Error("Worker target revision is unavailable or changed");
      await deps.queue.recordRevision(job, revision);
      const scope = deps.queue.classificationScope(job.projectId);
      const notifier = prepared.options.notifier;
      if (notifier)
        deps.queue.deferClassificationNotification(job, async (runIds) => {
          const classifications = new PgClassificationStore(
            deps.queue.db,
            job.projectId,
            undefined,
            scope
          );
          for (const runId of runIds) {
            const classification = (await classifications.getClassification(runId))?.classification;
            if (!classification) continue;
            const result = await deps.queue.db.pool.query<{
              verdict: JobOutcome["verdict"];
              error_reason: "budget" | null;
            }>("SELECT verdict,error_reason FROM qa.runs WHERE project_id=$1 AND id=$2", [
              job.projectId,
              runId,
            ]);
            try {
              await notifier.notify({
                batchId: job.batchId,
                runs: [
                  {
                    runId,
                    verdict: result.rows[0]!.verdict,
                    classification,
                    ...(result.rows[0]!.error_reason === "budget" && {
                      errorReason: "budget" as const,
                    }),
                    ...prepared.options.classificationOwners,
                  },
                ],
              });
            } catch {
              try {
                console.warn("QA classification notification failed");
              } catch {
                /* Notification diagnostics cannot prevent subsequent classified runs. */
              }
            }
          }
        });
      const redactor = new SecretRedactor();
      const credentials = deps.credentials(
        {
          projectId: job.projectId,
          trigger: job.trigger,
          createdBy: job.createdBy,
          requestedBy: job.trigger === "developer" ? job.createdBy : undefined,
          modelAccess: job.request.modelAccess,
        },
        redactor
      );
      const guard = (client: Parameters<typeof lockJob>[0]) => lockJob(client, job);
      leases = new DbLeasePool(
        deps.queue.db,
        job.projectId,
        job.owner,
        deps.resolveResource,
        guard
      );
      const executor: Executor = {
        async provision(spec, lifetime) {
          signal.throwIfAborted();
          await deps.queue.db.transaction(guard);
          uncertainProvision = true;
          const handle = await prepared.options.executor.provision(spec, lifetime);
          stages.add(handle);
          uncertainProvision = false;
          // Executors can key private state by handle identity (E2B uses a WeakMap).
          const dispose = handle.asyncDispose.bind(handle);
          handle.asyncDispose = async () => {
            await dispose();
            stages.delete(handle);
          };
          return handle;
        },
      };
      const flowRevision = options.flowRevision;
      const executionSnapshot =
        flowRevision &&
        /^[a-f0-9]{64}$/.test(flowRevision) &&
        Object.values(plan.views).some(({ surface }) => surface === "web")
          ? captureExecutionSnapshot({
              config: {
                projectId: job.projectId,
                heal: options.heal,
                targets: {
                  [target]: {
                    url: options.target.url,
                    revision: /^[a-f0-9]{40,64}$/.test(revision ?? "") ? revision : undefined,
                    allow: page?.allowedHosts ?? [new URL(options.target.url).hostname],
                    access: page?.access ? "cloudflare" : "none",
                  },
                },
              },
              definitions: {
                flow: { source: plan.key, sha256: flowRevision },
                suite: null,
                config: null,
              },
              plan,
              targetName: target,
              runtime: options.runtimeId ?? job.request.runtime,
              modelAccess: options.modelAccess,
              retries: 0,
              placement,
              agentAt: options.agentAt,
              headed: options.stage?.headed,
              level: options.level,
              versions: await sourceVersions(options.root),
              env: options.env ?? {},
              publicEnv: options.consumerPublicEnv,
              subscriptionToken: options.subscriptionToken,
            })
          : undefined;
      const store = jobRunStore(deps.queue, job, deps.objects);
      const engine = createEngine({
        ...prepared.options,
        allowConsumerHooks: prepared.options.allowConsumerHooks ?? false,
        billing:
          job.trigger === "developer" &&
          job.request.modelAccess === "personal" &&
          job.request.runtime === "claude-code"
            ? "subscription"
            : "metered",
        runId: job.runId,
        visualBaseline: {
          caseId: resultCaseId(job.projectId, plan.traceability?.caseId ?? plan.key),
          environment: target,
        },
        batchId: job.batchId,
        principalId: job.createdBy,
        providers,
        executor,
        redactor,
        credentials,
        retries: 0,
        // Queue-managed retry completion owns quarantine transitions and notifications.
        flowStatus: undefined,
        notifier: undefined,
        classificationScope: scope,
        classifications: new PgClassificationStore(deps.queue.db, job.projectId, guard, scope),
        targetRevision: prepared.verifyRevision,
        runStore: {
          ...store,
          createRun: (input) =>
            store.createRun({
              ...input,
              metadata: {
                ...input.metadata,
                attempt: job.retryOf ? 2 : 1,
                ...(executionSnapshot && { executionSnapshot }),
                ...(options.quarantine && { quarantinePolicy: options.quarantine }),
                resultTrace: buildResultTrace({
                  ...resultInput,
                  targetRevision: revision,
                  environment: {
                    ...resultInput.environment,
                    origin: new URL(options.target.url).origin,
                  },
                }),
                ...(prepared.options.classificationOwners
                  ? { flowOwner: prepared.options.classificationOwners.flowOwner }
                  : {}),
              },
            }),
        },
        onCleanup: (runId, confirmed) => {
          engineCleanupConfirmed = runId === job.runId && confirmed;
        },
        leases: {
          acquire: async (spec, leaseSignal) => {
            pendingAcquisitions++;
            try {
              const lease = await leases!.acquire(
                { ...spec, ttlMs: ((prepared.plan.budget?.minutes ?? 15) + 60) * 60_000 },
                leaseSignal
              );
              acquired.add(lease.id);
              return lease;
            } finally {
              pendingAcquisitions--;
            }
          },
          // The conductor may request release before stage disposal. Hold accounts until disposal is confirmed.
          release: async (lease) => {
            releases.set(lease.id, lease);
          },
        },
      });
      engineStarted = true;
      const result = await engine.run(prepared.plan, signal);
      const cleanupConfirmed = await releaseConfirmed();
      await deps.publish(
        job,
        prepared.options.root,
        redactor,
        new PgArtifactCatalog(deps.queue.db, job.projectId, job)
      );
      const after = await prepared.verifyRevision();
      return {
        verdict: result.verdict,
        cleanupConfirmed,
        verifiedRevision: after === revision ? revision : null,
        infrastructureFailure: !!result.runs[0]?.infrastructureFailure,
      };
    } catch (cause) {
      let cleanupConfirmed = false;
      try {
        cleanupConfirmed = await releaseConfirmed();
      } catch {
        // Failed account release is still uncertain even when every stage stopped.
      }
      throw new JobExecutionError(
        {
          verdict: signal.aborted ? "canceled" : "error",
          cleanupConfirmed,
          infrastructureFailure: true,
        },
        cause
      );
    }
  };
}
