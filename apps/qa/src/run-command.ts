import { validateCodexSubscriptionModels } from "@corvo/qa-agents";
import { readModelEnv, resolveRunModel } from "./run-model";
import { ModelConfigError, validateModel } from "@corvo/qa-engine/model-settings";
import { resolveAccessBinding } from "./access-binding";
import { RunSetupError } from "./run-setup-error";
import { isProtectedTarget } from "@corvo/qa-engine";
import { confirmRunEstimate, type BudgetPrompt } from "./budget-confirmation";
import { writeWatchState, removeWatchState } from "./watch-state";
import { e2bConfig } from "./adapters/e2b-client";
import { notifyHeals, healNotificationChannel } from "./heal-notification";
import { loadPersonas } from "./personas";
import { gmailCredentialsSchema } from "./vendor/gmail";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  compile,
  CompileError,
  loadProviderRegistry,
  loadClassificationRegistry,
  sumRunUsage,
  quarantinePolicySchema,
  type RunUsage,
  SecretRedactor,
  selectAgentPlacement,
  targetAllowsUrl,
  type RunStore,
  type RepeatResult,
  type FlowLifecycleStore,
  type FlowStatusStore,
} from "@corvo/qa-engine";
import { type RunEvent } from "@corvo/qa-engine/protocol";
import { actorPermissions, resolveSystems, systemSecretValues } from "./system-config";
import { createEngine, FlowStatusWriteError, type EngineAdapters } from "./engine";
import { findQaRoot, loadConfig, loadFlowDocument, loadFlowDocuments } from "./flow-loader";
import { FileRunStore } from "./adapters/file-run-store";
import { hasCode, runDirectory } from "./adapters/local-files";
import { readLocalEnv } from "./adapters/local-env";
import { generateReport } from "./report/generate";
import { captureExecutionSnapshot, sourceVersions } from "./execution-snapshot";
import { buildResultTrace, readRunContext, resultCaseId } from "./result-trace";
import { readConsumerManifest } from "./hooks/consumer";
import { TerminalReporter } from "./terminal-reporter";
import { scanRunArtifacts } from "./artifact-scan";
import { QaDatabase, postgresNow } from "./db/database";
import { PgFlowStatus } from "./db/flow-status";
import { printRepeat } from "./quarantine-command";
import { selectByLifecycle } from "./flow-lifecycle";
import { FileTrialAudit } from "./adapters/file-trial-audit";
import { PgTrialAudit } from "./db/trial-audit";
import { printTrial, summarizeTrial, type TrialGroup } from "./trial-audit";
import { attemptAuditSchema } from "./attempt-audit";

export interface RunOptions {
  acceptEstimate?: boolean;
  runContext?: string;
  executor?: string;
  agentAt?: string;
  root?: string;
  target?: string;
  runtime?: string;
  modelAccess?: string;
  model?: string;
  headed?: boolean;
  level?: string;
  replay?: string;
  tag?: string;
  persona?: string;
  retries?: number;
  repeat?: number;
  dependentTrials?: boolean;
}
export interface RunAdapters extends EngineAdapters, BudgetPrompt {
  studio?: {
    runId: string;
    verify: (
      config: Awaited<ReturnType<typeof loadConfig>>,
      doc: Awaited<ReturnType<typeof loadFlowDocument>>,
      model?: string,
      provider?: string,
      auth?: string
    ) => void;
    created: () => void;
    saved: () => void;
  };
  lifecycle?: FlowLifecycleStore;
  output?: (line: string) => void;
  signal?: AbortSignal;
}

export async function runCommand(
  path: string,
  options: RunOptions,
  adapters: RunAdapters = {}
): Promise<number> {
  const runContext = await readRunContext(options.runContext);
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100)
    throw new Error("--repeat must be an integer between 1 and 100");
  if (options.dependentTrials && options.repeat === undefined)
    throw new Error("--dependent-trials requires --repeat");
  if (options.executor && options.executor !== "local-host" && options.executor !== "e2b")
    throw new Error("--executor must be local-host or e2b");
  const placement = options.executor === "e2b" ? "e2b" : "local-host";
  const notificationChannel = healNotificationChannel(process.env);
  if (options.runtime && options.runtime !== "claude-code" && options.runtime !== "codex")
    throw new Error("--runtime must be claude-code or codex");
  if (options.agentAt && options.agentAt !== "host" && options.agentAt !== "stage")
    throw new Error("--agent-at must be host or stage");
  if (options.modelAccess && options.modelAccess !== "login" && options.modelAccess !== "env")
    throw new Error("--model-access must be login or env");
  const requested = options.agentAt as "host" | "stage" | undefined;
  if (options.modelAccess)
    selectAgentPlacement({
      stage: placement,
      origin: "cli",
      requested,
      modelAccess: options.modelAccess === "env" ? "env" : "login",
    });
  const cloud = placement === "e2b" ? e2bConfig(process.env) : undefined;
  const retries = options.retries ?? 1;
  if (retries !== 0 && retries !== 1) throw new Error("--retries must be 0 or 1 in P1");
  if (options.level !== undefined && options.level !== "pixel")
    throw new Error("--level only accepts pixel");
  if (options.replay !== undefined && options.replay !== "off")
    throw new Error("--replay only accepts off");
  const root = options.root ? resolve(options.root) : findQaRoot(path);
  const providers = await loadProviderRegistry();
  const config = await loadConfig(root, providers);
  if (!config.projectId)
    throw new Error(
      "Missing projectId in config.yaml; configure a persistent opaque projectId once and commit it with the project"
    );
  const targetName = options.target ?? "local";
  const target =
    config.targets && Object.hasOwn(config.targets, targetName)
      ? config.targets[targetName]
      : undefined;
  if (!target)
    throw new Error(
      `Unknown target ${targetName}; available targets: ${Object.keys(config.targets ?? {}).join(", ") || "none"}. Configure ${join(root, "config.yaml")}`
    );
  if (!targetAllowsUrl(target, target.url))
    throw new Error(`Target ${targetName} URL is outside its allow list`);
  const trigger = (await stat(path)).isDirectory() ? "suite" : "manual";
  let flows =
    trigger === "suite"
      ? await loadFlowDocuments(root, path, undefined, providers)
      : [await loadFlowDocument(path, root, providers)];
  if (adapters.studio) {
    if (trigger !== "manual" || isProtectedTarget(targetName, target) || flows.length !== 1)
      throw new Error("Target unavailable in Studio");
  }
  if (options.tag) flows = flows.filter(({ flow }) => flow.tags?.includes(options.tag!));
  if (!flows.length) throw new Error("No flows match the selection");
  const loaded = flows;
  flows = await withLifecycle(adapters, config.projectId, (lifecycle) =>
    selectByLifecycle(loaded, trigger, lifecycle, adapters.output ?? console.log)
  );
  if (!flows.length) throw new Error("No flows match the selection");
  if (options.repeat !== undefined && flows.length !== 1)
    throw new Error("--repeat requires exactly one selected flow");
  const modelEnv = { ...(await readModelEnv(root)), ...process.env };
  const selections = flows.map(({ flow, diagnostic }) => {
    try {
      const selection = resolveRunModel(
        flow.modelSettings,
        modelEnv,
        options,
        !!adapters.credentials,
        join(root, ".env")
      );
      const agentAt = selectAgentPlacement({
        stage: placement,
        origin: "cli",
        requested,
        modelAccess: selection.modelAccess,
      });
      if (
        agentAt === "stage" &&
        (selection.runtimeId === "codex" || config.heal?.runtime === "codex")
      )
        throw new Error("Codex requires a host agent");
      for (const role of ["judge", "reviewer", "classifier"] as const)
        validateModel(
          selection.provider,
          config[role]?.localModel?.[selection.provider],
          `config.yaml ${role}.localModel.${selection.provider}`
        );
      const healRuntime = config.heal?.runtime ?? selection.runtimeId;
      if (selection.modelCredentials && healRuntime !== selection.runtimeId && healRuntime !== "pi")
        throw new Error("Heal runtime must match the API key provider");
      let healCredentials;
      if (healRuntime === "pi") {
        const provider = modelEnv.OPENAI_API_KEY ? "openai" : "anthropic";
        const name = provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
        const key = modelEnv[name];
        if (!key && !adapters.credentials && !adapters.healRuntime)
          throw new Error(`Pi healing requires ${name} in .env or the process environment`);
        if (!(provider === "openai" && modelEnv.OPENAI_BASE_URL))
          validateModel(
            provider,
            config.heal?.model,
            provider === "openai"
              ? "config.yaml heal.model (Pi selected OpenAI because OPENAI_API_KEY is set)"
              : "config.yaml heal.model"
          );
        healCredentials = {
          mode: "env" as const,
          env: {
            ...(key && { [name]: key }),
            ...(provider === "openai" &&
              modelEnv.OPENAI_BASE_URL && { OPENAI_BASE_URL: modelEnv.OPENAI_BASE_URL }),
          },
        };
      } else {
        validateModel(
          healRuntime === "codex" ? "openai" : "anthropic",
          config.heal?.model ?? (healRuntime === selection.runtimeId ? selection.model : undefined),
          "config.yaml heal.model"
        );
      }
      return { ...selection, agentAt, healCredentials };
    } catch (error) {
      if (!(error instanceof ModelConfigError) || !error.field?.startsWith("modelSettings."))
        throw error;
      throw new Error(
        diagnostic(
          { path: error.field.split("."), message: `Flow ${flow.key}: ${error.message}` },
          "model"
        ),
        { cause: error }
      );
    }
  });
  const catalogModels = new Set<string>();
  for (const selection of selections) {
    if (selection.auth !== "subscription") continue;
    if (selection.runtimeId === "codex" && !adapters.runtime) {
      if (selection.model) catalogModels.add(selection.model);
      for (const role of ["judge", "reviewer", "classifier"] as const) {
        const model = config[role]?.localModel?.openai;
        if (model) catalogModels.add(model);
      }
    }
    if (
      (config.heal?.runtime ?? selection.runtimeId) === "codex" &&
      config.heal?.model &&
      !adapters.healRuntime
    )
      catalogModels.add(config.heal.model);
  }
  await validateCodexSubscriptionModels(catalogModels);
  if (adapters.studio)
    adapters.studio.verify(
      config,
      flows[0],
      selections[0].model,
      selections[0].provider,
      selections[0].auth
    );
  const plans = flows.map((document) => {
    const { flow } = document;
    try {
      return compile(
        {
          ...flow,
          ...(cloud ? { budget: { ...flow.budget, minutes: flow.budget?.minutes ?? 15 } } : {}),
          actors: Object.fromEntries(
            Object.entries(flow.actors).map(([name, actor]) => [
              name,
              {
                ...actor,
                ...(actor.kind !== "system"
                  ? { persona: options.persona ?? actor.persona ?? "default" }
                  : {}),
              },
            ])
          ),
        },
        undefined,
        {
          providers,
          target: {
            name: targetName,
            access: target.access,
            protected: isProtectedTarget(targetName, target),
            placement,
          },
        }
      );
    } catch (error) {
      if (!(error instanceof CompileError)) throw error;
      const message = error.issues.map((issue) => document.diagnostic(issue, "compile")).join("\n");
      if (
        error.issues.some(
          (issue) => issue.message.startsWith("Unsupported ") && issue.path[0] === "views"
        )
      )
        throw new RunSetupError("unsupported-surface", message, { cause: error });
      throw new Error(message, { cause: error });
    }
  });
  const personas = await loadPersonas(
    root,
    plans.flatMap((plan) =>
      plan.lanes.filter((lane) => lane.kind === "user").map((lane) => lane.spec.persona!)
    )
  );
  for (const plan of plans)
    if (isProtectedTarget(targetName, target) && plan.prod !== "safe")
      throw new Error(`Flow ${plan.key} must declare prod: safe for target ${targetName}`);
  const classificationScope =
    adapters.classificationScope ??
    (adapters.runStore instanceof FileRunStore
      ? adapters.runStore.classificationScope
      : loadClassificationRegistry().forProject(config.projectId));
  const store = adapters.runStore ?? new FileRunStore(root, classificationScope);
  await confirmRunEstimate({
    ...adapters,
    flows: plans.map((plan) => plan.key),
    recentUsage: store.recentUsage?.bind(store),
    thresholds: config.confirmAbove,
    subscription: selections.every(({ modelAccess }) => modelAccess === "login"),
    acceptEstimate: options.acceptEstimate,
    attempts: (retries + 1) * repeat,
  });
  const env = await optionalEnv(root);
  const stageTarget = isProtectedTarget(targetName, target)
    ? "prod"
    : targetName === "local"
      ? "dev"
      : "staging";
  const systems = new Map(
    plans.map((plan) => [plan, resolveSystems(stageTarget, target.systems, env, plan)])
  );
  let access;
  if (target.access === "cloudflare") {
    if (!env.QA_CF_ACCESS_CLIENT_ID || !env.QA_CF_ACCESS_CLIENT_SECRET)
      throw new RunSetupError(
        "access-credentials",
        `Cloudflare Access requires QA_CF_ACCESS_CLIENT_ID and QA_CF_ACCESS_CLIENT_SECRET in ${join(root, ".env.local")}`
      );
    if (new URL(target.url).protocol !== "https:")
      throw new RunSetupError("access-https", "Cloudflare Access requires an HTTPS target");
    access = {
      origin: new URL(target.url).origin,
      clientId: env.QA_CF_ACCESS_CLIENT_ID,
      clientSecret: env.QA_CF_ACCESS_CLIENT_SECRET,
    };
  }
  const accessBinding =
    target.access && target.access !== "cloudflare"
      ? resolveAccessBinding(providers, target.access, targetName, target.url, {
          ...process.env,
          ...env,
        })
      : undefined;
  for (const [plan, config] of systems) {
    for (const capability of plan.providers ?? []) {
      if (
        capability.kind === "tool" &&
        ["db", "logs", "github"].includes(capability.id) &&
        capability.provider === "open-qa" &&
        !config?.[capability.id as "db" | "logs" | "github"]
      )
        throw new RunSetupError(
          "configuration",
          `Tool ${capability.id} requires target.systems configuration`
        );
    }
  }
  const output = adapters.output ?? console.log;
  const versions = await sourceVersions(root);
  const batchId = `batch_${randomUUID()}`;
  const brief = { qaMd: await optionalText(join(root, "qa.md")), personas };
  output(`${batchId} · ${plans.length} flow(s) · target ${targetName} · stage ${placement}`);
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("Run canceled"));
  // Keep handlers until cleanup completes, including repeated termination signals.
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  process.on("SIGHUP", cancel);
  const signal = adapters.signal
    ? AbortSignal.any([controller.signal, adapters.signal])
    : controller.signal;
  const localStore = store instanceof FileRunStore;

  const reports = new Map<string, string>();
  let code = 0;
  let database: QaDatabase | undefined;
  const repeatResult: RepeatResult = {
    startedAt: Date.now(),
    finishedAt: Date.now(),
    target: targetName,
    requested: repeat,
    runs: [],
  };
  const usage: RunUsage[] = [];
  try {
    database =
      !adapters.flowStatus && process.env.QA_DATABASE_URL
        ? new QaDatabase(process.env.QA_DATABASE_URL)
        : undefined;
    const flowStatus =
      adapters.flowStatus ?? (database ? new PgFlowStatus(database, config.projectId) : undefined);
    const audit =
      options.repeat === undefined
        ? undefined
        : database
          ? new PgTrialAudit(database, config.projectId)
          : new FileTrialAudit(root, config.projectId);
    const localAudit =
      database && localStore && audit ? new FileTrialAudit(root, config.projectId) : undefined;
    const trialTime = (localTime = Date.now()) =>
      database ? postgresNow(database.pool) : localTime;
    const appendTrialReceipt = async (
      groupId: string,
      receipt: Parameters<FileTrialAudit["append"]>[1]
    ) => {
      await audit!.append(groupId, receipt);
      await localAudit?.append(groupId, receipt);
    };
    let group: TrialGroup | undefined;
    let quarantinedAtGroupStart = false;
    const trials = plans.flatMap((plan) =>
      Array.from({ length: repeat }, (_, index) => ({ plan, index: index + 1 }))
    );
    for (const { plan, index } of trials) {
      const { runtimeId, model, modelAccess, modelCredentials, agentAt, healCredentials } =
        selections[plans.indexOf(plan)];
      const subscriptionToken =
        modelAccess === "login" && runtimeId === "claude-code"
          ? process.env.CLAUDE_CODE_OAUTH_TOKEN
          : undefined;
      if (index === 1)
        output(
          `${plan.key} · ${runtimeId} (${modelAccess === "env" ? "API key" : "subscription login"}) · model ${model ?? "runtime default"} · agent ${agentAt}`
        );
      if (subscriptionToken && index === 1)
        output("Using CLAUDE_CODE_OAUTH_TOKEN for subscription login");
      const context = { runtime: runtimeId, modelAccess, agentAt } as const;
      const reporter = new TerminalReporter(plan, output);
      const redactor = new SecretRedactor();
      const blocked = new Set<string>();
      const scans = new Map<string, Awaited<ReturnType<typeof scanRunArtifacts>>>();
      const healEvents = new Map<string, Extract<RunEvent, { kind: "heal_result" }>[]>();
      const snapshot = captureExecutionSnapshot({
        config,
        definitions: flows[plans.indexOf(plan)].definitions,
        plan,
        targetName,
        runtime: runtimeId,
        placement,
        agentAt,
        modelAccess,
        retries,
        headed: options.headed,
        level: options.level,
        versions,
        env,
        publicEnv: readConsumerManifest(root)?.publicEnv,
        subscriptionToken,
        systemSecrets: [
          ...systemSecretValues(systems.get(plan)),
          ...(accessBinding?.secrets ?? []),
        ],
      });
      const caseId = resultCaseId(snapshot.projectId, plan.traceability?.caseId ?? plan.key);
      if (audit && !group) {
        const state = await flowStatus?.get(plan.key);
        quarantinedAtGroupStart = state?.status === "quarantined";
        const { expiresAfterHours, evidenceMaxAgeHours, minimumPassedTrials, flakyStreak } =
          config.quarantine ?? quarantinePolicySchema.parse({});
        group = redactor.json({
          schemaVersion: 1,
          groupId: `trial:${batchId}:${caseId}`,
          projectId: config.projectId,
          batchId,
          caseId,
          flow: plan.key,
          caseRevision: snapshot.definitions.flow.sha256,
          target: targetName,
          targetRevision: "revision" in snapshot.target ? (snapshot.target.revision ?? null) : null,
          generation: state?.generation ?? null,
          planned: repeat,
          startedAt: await trialTime(repeatResult.startedAt),
          environment: snapshot,
          ...(options.dependentTrials && { independent: false }),
          quarantinePolicy: {
            expiresAfterHours,
            evidenceMaxAgeHours,
            minimumPassedTrials,
            flakyStreak,
          },
        });
        await audit.create(group);
        await localAudit?.create(group);
        output(`Trial group ${group.groupId}`);
      }
      if (signal.aborted && !adapters.studio) {
        code = Math.max(code, 1);
        break;
      }
      const recordTrial = async (completed: { runId: string; quarantined?: boolean }) => {
        if (group)
          await appendTrialReceipt(group.groupId, {
            kind: "trial-finished",
            index,
            attemptId: completed.runId,
            quarantined: completed.quarantined ?? false,
          });
      };
      const finished: string[] = [];
      const runStore: RunStore = {
        ...(store.listRuns && { listRuns: store.listRuns.bind(store) }),
        async recordClassifierUsage(id, samples) {
          await store.recordClassifierUsage?.(id, samples);
          if (group && samples.length)
            await appendTrialReceipt(group.groupId, {
              kind: "classifier-usage",
              attemptId: id,
              usage: [...samples],
            });
        },
        createRun: async (run) => {
          Object.assign(engine.observation, snapshot.observed);
          const resultTrace = buildResultTrace({
            projectId: snapshot.projectId,
            flow: plan.key,
            plan,
            context: runContext,
            attemptId: run.id,
            retryOf: typeof run.metadata?.retryOf === "string" ? run.metadata.retryOf : undefined,
            batchId,
            trial:
              options.repeat === undefined
                ? null
                : { groupId: `trial:${batchId}:${caseId}`, index, count: repeat },
            caseRevision: snapshot.definitions.flow.sha256,
            target: snapshot.target.name,
            targetRevision: "revision" in snapshot.target ? snapshot.target.revision : null,
            commit: snapshot.versions.commit,
            parameters: {
              ...context,
              placement,
              headed: snapshot.effective.headed,
              level: snapshot.effective.level,
              persona: options.persona,
              replay: options.repeat !== undefined || options.replay === "off" ? "off" : "enabled",
            },
            environment: {
              ...snapshot.versions,
              origin: snapshot.target.origin,
              suite: snapshot.definitions.suite?.sha256,
              config: snapshot.definitions.config?.sha256,
              zone: snapshot.timeZone.value,
            },
          });
          await store.createRun(
            redactor.json({
              ...run,
              metadata: {
                ...run.metadata,
                batchId,
                target: targetName,
                ...context,
                executionSnapshot: { ...snapshot, capturedAt: run.startedAt },
                resultTrace,
              },
            })
          );
          if (group)
            await appendTrialReceipt(group.groupId, {
              kind: "attempt-started",
              trace: redactor.json(resultTrace),
            });
          adapters.studio?.created();
          output(`  ${plan.key} · ${run.id}`);
        },
        appendEvents: async (id, events: readonly RunEvent[]) => {
          await store.appendEvents(
            id,
            events.map((event) =>
              event.kind === "run_phase" && event.phase === "queued"
                ? { ...event, ...context }
                : event
            )
          );
          for (const event of events) {
            reporter.event(event);
            if (event.kind === "heal_result") {
              const entries = healEvents.get(id) ?? [];
              entries.push(event);
              healEvents.set(id, entries);
            }
          }
        },
        finishRun: async (id, result) => {
          if (localStore) await removeWatchState(root, id);
          await store.finishRun(id, { ...result, executionObservation: { ...engine.observation } });
          if (group)
            await appendTrialReceipt(group.groupId, {
              kind: "attempt-finished",
              attemptId: id,
              at: await trialTime(result.finishedAt),
              verdict: result.verdict,
              ...(result.attemptAudit && { audit: attemptAuditSchema.parse(result.attemptAudit) }),
              observation: { ...engine.observation },
              ...(result.evidence && { evidence: result.evidence }),
              ...(result.outcome && { outcome: result.outcome }),
              ...(result.usage && { usage: result.usage }),
            });
          adapters.studio?.saved();
          if (localStore) finished.push(id);
        },
      };
      const engine = createEngine({
        runId: adapters.studio?.runId,
        batchId,
        heal: config.heal,
        replay: options.repeat !== undefined ? "off" : options.replay,
        judgeConfig: config.judge,
        reviewerConfig: config.reviewer,
        classifierConfig: config.classifier,
        classifications:
          adapters.classifications ?? (localStore ? (store as FileRunStore) : undefined),
        targetRevision:
          adapters.targetRevision ?? (target.revision ? async () => target.revision! : undefined),
        flowRevision: flows[plans.indexOf(plan)].definitions.flow.sha256,
        visualBaseline: { caseId, environment: targetName },
        quarantine: config.quarantine,
        quarantineCaseId: caseId,
        quarantineTarget: targetName,
        ...adapters,
        classificationScope,
        flowStatus,
        onStage: async (id, handle) => {
          await adapters.onStage?.(id, handle);
          if (localStore && handle.screenAccess)
            await writeWatchState(root, id, handle.screenAccess);
        },
        redactor,
        root,
        placement,
        agentAt,
        modelAccess,
        modelCredentials,
        model,
        healCredentials,
        ...(cloud
          ? {
              e2b: {
                projectId: config.projectId,
                batchId,
                imageTag: cloud.imageTag,
                budgetMs: Math.ceil(plan.budget!.minutes! * 60_000),
              },
            }
          : {}),
        target,
        brief,
        env,
        subscriptionToken,
        runtimeId,
        retries,
        level: options.level,
        runStore,
        stage: {
          ...(Object.values(plan.views).some((view) => view.surface === "email")
            ? { email: requiredEmail(env) }
            : {}),
          systems: systems.get(plan),
          redactions: accessBinding?.secrets,
          headed: options.headed,
          ...(Object.values(plan.views).some((view) => view.surface === "discord")
            ? { discord: { botToken: requiredDiscordToken(env) } }
            : {}),
          page: {
            target: stageTarget,
            allowedOrigins: [],
            allowedHosts: target.allow,
            targetOrigin: new URL(target.url).origin,
            access,
            accessHeaders: accessBinding?.accessHeaders,
            permissions: actorPermissions(plan, providers),
          },
        },
      });
      const finalizeArtifacts = async () => {
        if (!localStore) return;
        for (const id of finished) {
          try {
            reports.set(id, await generateReport(root, id, config.projectId));
          } catch {
            // A derived artifact must not change the persisted verdict or interrupt retries.
            // Do not echo parser errors: they can contain recorded page content.
            output(
              `  Report not generated for ${id}; run result saved. Use open-qa open ${id} to inspect the run directory.`
            );
          }
          let diagnostic: string;
          try {
            const scan = await scanRunArtifacts(root, id, redactor);
            await store.recordArtifactScan(id, scan);
            scans.set(id, scan);
            if (scan.status === "passed") continue;
            diagnostic = "inspect artifactScan in run.json locally";
          } catch {
            diagnostic = "could not complete and record the artifact scan";
          }
          blocked.add(id);
          reports.delete(id);
          code = 2;
          output(`  secret-leak · ${id} · artifact sharing blocked; ${diagnostic}`);
        }
      };
      let result: Awaited<ReturnType<typeof engine.run>>;
      try {
        result = await engine.run(plan, signal).then(
          async (completed) => {
            await recordTrial(completed);
            if (group && index === group.planned) {
              await appendTrialReceipt(group.groupId, {
                kind: "group-finished",
                at: await trialTime(),
              });
            }
            if (localStore && flowStatus) {
              const [state] =
                completed.quarantined && flowStatus instanceof PgFlowStatus
                  ? await flowStatus.list([plan.key])
                  : [];
              const deadline = state?.quarantineDeadline;
              await store.recordQuarantine(
                completed.runId,
                completed.quarantined,
                deadline?.overdue ? deadline.expiresAt : undefined
              );
            }
            await finalizeArtifacts();
            return completed;
          },
          async (error: unknown) => {
            try {
              await finalizeArtifacts();
            } catch {
              // Preserve the execution error if artifact finalization also fails.
            }
            throw error;
          }
        );
      } catch (error) {
        if (!(error instanceof FlowStatusWriteError)) throw error;
        const completed = error.result;
        output(error.message);
        if (!blocked.has(completed.runId))
          output(
            `  ${completed.verdict} · ${localStore ? (reports.get(completed.runId) ?? runDirectory(root, completed.runId)) : completed.runId}`
          );
        if (options.repeat !== undefined) {
          repeatResult.runs.push({
            runId: completed.runId,
            verdict: completed.verdict,
            category: completed.category,
            ...(completed.taxonomy && { taxonomy: completed.taxonomy }),
          });
          repeatResult.finishedAt = Date.now();
          try {
            await flowStatus?.saveRepeat(plan.key, repeatResult);
          } catch {
            output(
              "Repeat result was not saved to QA PostgreSQL; inspect the completed runs locally"
            );
          }
          printRepeat(repeatResult, output);
        }
        return 2;
      }
      repeatResult.runs.push({
        runId: result.runId,
        verdict: result.verdict,
        category: result.category,
        ...(result.taxonomy && { taxonomy: result.taxonomy }),
      });
      if (!result.quarantined && localStore && notificationChannel)
        for (const [id, notifications] of healEvents) {
          const scan = scans.get(id);
          if (scan?.status !== "passed" || !notifications.length) continue;
          try {
            await notifyHeals({
              root,
              runId: id,
              events: notifications,
              channel: notificationChannel,
              token: requiredDiscordToken(env),
              redactor,
              scan,
            });
          } catch {
            output("  Discord self-heal notification failed; inspect the local report");
          }
        }

      usage.push(...result.runs.flatMap((run) => (run.usage ? [run.usage] : [])));
      if (localStore)
        for (const run of result.runs) {
          const classification = (await (store as FileRunStore).getClassification(run.runId))
            ?.classification;
          if (classification)
            output(
              `  ${run.runId} · ${classification.category ?? "needs review"} · ${classification.reason}`
            );
        }
      if (signal.aborted || result.verdict === "canceled") code = Math.max(code, 1);
      else if (!result.quarantined)
        code = Math.max(code, result.verdict === "error" ? 2 : result.verdict === "passed" ? 0 : 1);
      if (result.quarantined) output(`  ${plan.key} · quarantined · result is non-blocking`);
      if (!blocked.has(result.runId))
        output(
          `  ${result.verdict} · ${localStore ? (reports.get(result.runId) ?? runDirectory(root, result.runId)) : result.runId}`
        );
    }
    if (options.repeat !== undefined) {
      repeatResult.finishedAt = Date.now();
      if (group) {
        let history = await audit!.get(group.groupId);
        if (history && !history.receipts.some(({ kind }) => kind === "group-finished")) {
          await appendTrialReceipt(group.groupId, {
            kind: "group-finished",
            at: await trialTime(repeatResult.finishedAt),
          });
          history = await audit!.get(group.groupId);
        }
        if (history) printTrial(summarizeTrial(history), output);
        if (database && flowStatus instanceof PgFlowStatus && quarantinedAtGroupStart) {
          const decision = await flowStatus.autoRelease(group.flow, {
            groupId: group.groupId,
            generation: group.generation ?? -1,
            caseId: group.caseId,
            revision: group.caseRevision,
            targetRevision: group.targetRevision,
            policy: config.quarantine ?? quarantinePolicySchema.parse({}),
          });
          output(
            decision.ok
              ? `  ${group.flow} · quarantine released automatically`
              : `  ${group.flow} · automatic quarantine release denied · ${decision.reason}`
          );
        }
      }
      await flowStatus?.saveRepeat(plans[0]!.key, repeatResult);
      printRepeat(repeatResult, output);
      if (!flowStatus)
        output(
          "Repeat result was not saved to QA PostgreSQL; configure QA_DATABASE_URL to check for automatic quarantine release"
        );
    }
    output(`Batch usage: ${JSON.stringify(sumRunUsage(usage))}`);
    return signal.aborted ? Math.max(code, 1) : code;
  } catch (error) {
    if (database) {
      // eslint-disable-next-line preserve-caught-error -- Database errors may contain credentials or recorded private content.
      throw new Error("QA run failed; check QA PostgreSQL connectivity and applied migrations");
    }
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    process.off("SIGHUP", cancel);
    await database?.close();
  }
}
function requiredDiscordToken(env: Record<string, string | undefined>) {
  if (!env.QA_DISCORD_BOT_TOKEN)
    throw new Error("Discord views require QA_DISCORD_BOT_TOKEN in the QA inventory");
  return env.QA_DISCORD_BOT_TOKEN;
}

async function optionalText(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return "";
    throw error;
  }
}
async function optionalEnv(root: string) {
  try {
    await stat(join(root, ".env.local"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return {};
    throw error;
  }
  return readLocalEnv(root);
}

function requiredEmail(env: NodeJS.ProcessEnv) {
  const parsed = gmailCredentialsSchema.safeParse({
    clientId: env.QA_GMAIL_CLIENT_ID,
    clientSecret: env.QA_GMAIL_CLIENT_SECRET,
    refreshToken: env.QA_GMAIL_REFRESH_TOKEN,
  });
  if (!parsed.success)
    throw new Error(
      "Email requires QA_GMAIL_CLIENT_ID, QA_GMAIL_CLIENT_SECRET and QA_GMAIL_REFRESH_TOKEN"
    );
  return parsed.data;
}

async function withLifecycle<T>(
  adapters: RunAdapters,
  projectId: string,
  use: (lifecycle: FlowLifecycleStore | undefined) => Promise<T>
): Promise<T> {
  const injected =
    adapters.lifecycle ??
    (adapters.flowStatus && "states" in adapters.flowStatus
      ? (adapters.flowStatus as FlowStatusStore & FlowLifecycleStore)
      : undefined);
  if (injected || adapters.flowStatus || !process.env.QA_DATABASE_URL) return use(injected);
  const database = new QaDatabase(process.env.QA_DATABASE_URL);
  try {
    return await use(new PgFlowStatus(database, projectId));
  } finally {
    await database.close();
  }
}
