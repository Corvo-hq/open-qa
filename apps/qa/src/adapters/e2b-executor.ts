import { RemoteAgentRuntime } from "@corvo/qa-agents";
import { bounded } from "./e2b-bounded";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Executor, ProvisionSpec, StageClient, StageHandle } from "@corvo/qa-engine";
import type { HealthResponse } from "@corvo/qa-engine/protocol";
import type { LocalHostExecutorOptions } from "../local-host-executor";
import { HttpStageClient } from "../http-stage-client";
import { e2bOperation, stageDirectory, type QaE2bClient, type QaSandbox } from "./e2b-client";
import { attachE2bArtifacts } from "./e2b-artifacts";
import {
  E2bLifetime,
  E2B_LEASE_MS,
  E2B_FINALIZATION_MS,
  E2B_MAX_LIFETIME_MS,
} from "./e2b-lifetime";

export const qaId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export interface E2bExecutorOptions {
  client: QaE2bClient;
  projectId: string;
  batchId: string;
  imageTag: string;
  size?: "s" | "m" | "l";
  budgetMs: number;
  stage?: LocalHostExecutorOptions;
  startupTimeoutMs?: number;
  health?: (handle: StageHandle, signal: AbortSignal) => Promise<HealthResponse>;
}
export class E2bExecutor implements Executor {
  private readonly sandboxes = new WeakMap<StageHandle, QaSandbox>();
  private readonly clients = new WeakMap<StageHandle, StageClient>();
  constructor(private readonly options: E2bExecutorOptions) {
    const parsed = z
      .object({
        projectId: qaId,
        batchId: qaId,
        imageTag: z.string().regex(/^[a-f0-9]{20}$/),
        budgetMs: z
          .number()
          .int()
          .positive()
          .max(E2B_MAX_LIFETIME_MS - E2B_FINALIZATION_MS),
      })
      .safeParse(options);
    if (!parsed.success)
      throw new Error("QA_E2B_CONFIG: invalid project, batch, image tag or run budget");
  }
  connectStage(handle: StageHandle): StageClient {
    const client = this.clients.get(handle);
    if (!client) throw new Error("Unknown QA E2B stage handle");
    return client;
  }
  agentRuntime(handle: StageHandle, id: string): RemoteAgentRuntime {
    if (id !== "claude-code" && id !== "pi")
      throw new Error(
        "Stage CLI runtime unavailable; supported stage adapters are Claude Code and Pi"
      );
    const sandbox = this.sandboxes.get(handle);
    if (!sandbox?.startAgent) throw new Error("Stage agent transport unavailable");
    return new RemoteAgentRuntime(id, (start, signal) => {
      if (
        handle.actorTokens[start.actor] !== start.mcp.token ||
        start.mcp.url !== `${handle.endpoint}/mcp`
      )
        throw new Error("Stage agent requires its own actor MCP capability");
      return sandbox.startAgent!(
        {
          ...start,
          ...(id === "pi" ? { runtime: "pi" as const } : {}),
          mcp: { ...start.mcp, url: "http://127.0.0.1:4101/mcp" },
        },
        signal
      );
    });
  }
  async provision(spec: ProvisionSpec, signal?: AbortSignal): Promise<StageHandle> {
    signal?.throwIfAborted();
    if (spec.placement !== "e2b") throw new Error("e2b cannot provision another placement");
    if (!qaId.safeParse(spec.runId).success) throw new Error("Invalid QA run ID");
    if (
      !spec.actors.length ||
      spec.actors.some((actor) => !actor.trim()) ||
      new Set(spec.actors).size !== spec.actors.length
    )
      throw new Error("At least one unique, nonempty actor is required");
    if (spec.providers?.some((reference) => reference.provider !== "open-qa"))
      throw new Error("Managed E2B image does not support deployment-installed providers");
    if ((spec.views?.length ?? 0) > 6) throw new Error("QA E2B supports at most six views");
    const provisionedAt = performance.now();
    const lifetimeMs = this.options.budgetMs + E2B_FINALIZATION_MS;
    const timeoutMs = E2B_LEASE_MS;
    const size = (spec.views?.length ?? 1) <= 1 ? "s" : (spec.views?.length ?? 1) <= 3 ? "m" : "l";
    const template = `open-qa-stage-${this.options.size ?? size}:${this.options.imageTag}`;
    const startup = AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(this.options.startupTimeoutMs ?? 60_000),
    ]);
    let sandbox: QaSandbox | undefined;
    let disposal: Promise<void> | undefined;
    let lifetime: E2bLifetime | undefined;
    const dispose = () =>
      (disposal ??= (async () => {
        signal?.removeEventListener("abort", abort);
        if (lifetime) await lifetime.dispose();
        else if (sandbox)
          await e2bOperation("QA_E2B_KILL_FAILED", () =>
            bounded(sandbox!.kill(), AbortSignal.timeout(10_000))
          );
      })());
    const abort = () => {
      void dispose().catch(() => {});
    };
    const creating = e2bOperation("QA_E2B_CREATE_FAILED", () =>
      this.options.client.create(template, {
        timeoutMs,
        metadata: {
          owner: "open-qa",
          schema: "2",
          projectId: this.options.projectId,
          runId: spec.runId,
          batchId: this.options.batchId,
          template,
          expiresAt: String(Date.now() + lifetimeMs),
        },
      })
    );
    // A canceled API request can still create a sandbox. Reap late arrivals; TTL
    // and prune remain the fallback if the host dies or the provider loses the reply.
    void creating
      .then(async (late) => {
        if (startup.aborted && !sandbox)
          await e2bOperation("QA_E2B_KILL_FAILED", () =>
            bounded(late.kill(), AbortSignal.timeout(10_000))
          );
      })
      .catch(() => {});
    try {
      sandbox = await bounded(creating, startup);
      lifetime = new E2bLifetime(
        sandbox,
        Math.max(0, lifetimeMs - (performance.now() - provisionedAt))
      );
      signal?.addEventListener("abort", abort, { once: true });
      startup.throwIfAborted();
      const watchToken = randomBytes(32).toString("hex");
      const conductorToken = randomBytes(32).toString("hex");
      const actorTokens = Object.fromEntries(
        spec.actors.map((actor) => [actor, randomBytes(32).toString("hex")])
      );
      const stage = this.options.stage;
      const desktop = !!stage?.headed || !!spec.views?.some((view) => view.surface === "desktop");
      await bounded(
        e2bOperation("QA_E2B_START_FAILED", () =>
          sandbox!.start(
            {
              host: "0.0.0.0",
              port: 4101,
              providers: spec.providers,
              dir: stageDirectory,
              conductorToken,
              watchToken,
              actorTokens,
              headed: desktop,
              page: stage?.page,
              discord: stage?.discord,
              email: stage?.email,
              systems: stage?.systems,
              redactions: stage?.redactions,
            },
            desktop,
            startup
          )
        ),
        startup
      );
      const handle: StageHandle = {
        endpoint: sandbox.endpoint,
        ...(new URL(sandbox.endpoint).protocol === "https:"
          ? { screenAccess: { url: `${sandbox.endpoint}/watch`, token: watchToken } }
          : {}),
        placement: "e2b",
        image: { template },
        conductorToken,
        actorTokens,
        asyncDispose: dispose,
      };
      const client = new HttpStageClient(handle);
      while (true) {
        startup.throwIfAborted();
        try {
          const health = await bounded(
            this.options.health ? this.options.health(handle, startup) : client.health(startup),
            startup
          );
          if (health.status === "ready") break;
        } catch {
          startup.throwIfAborted();
        }
        await delay(100, undefined, { signal: startup });
      }
      startup.throwIfAborted();
      this.sandboxes.set(handle, sandbox);
      this.clients.set(handle, attachE2bArtifacts(client, sandbox));
      return handle;
    } catch (error) {
      const safe = startup.aborted
        ? new Error(
            "QA_E2B_TIMEOUT: provisioning canceled, stage startup failed or health never became ready"
          )
        : error;
      try {
        await dispose();
      } catch (cleanup) {
        throw new AggregateError([safe, cleanup], "Stage provisioning failed and cleanup failed", {
          cause: cleanup,
        });
      }
      throw safe;
    }
  }
}
