import { readVisualBaseline } from "./visual-baseline";
import { AttemptAuditCapture } from "./attempt-audit";
import { ReplayReader } from "@corvo/qa-inspect/server";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  runFlow,
  withModelBudget,
  selectAgentPlacement,
  type AgentPlacement,
  type ModelAccess,
  type ModelBudgetSummary,
  SecretRedactor,
  ModelJudge,
  ModelReviewer,
  loadClassificationRegistry,
  type ProjectClassificationRegistry,
  type Classifier,
  type Notifier,
  type ClassificationStore,
  type FlowStatusStore,
  type QuarantinePolicy,
  type BatchSummary,
  type Reviewer,
  type ReviewerConfig,
  type Judge,
  type JudgeConfig,
  privateEnvSecrets,
  type AgentRuntime,
  type CredentialResolver,
  type Executor,
  type HookRunner,
  type LeasePool,
  type RunStore,
  type RunHistory,
  type ReplayCache,
  type StageClient,
  type StageHandle,
  type ExecutionPlan,
  type ConductorDeps,
  type QaConfig,
  type ExecutionObservation,
  type ProviderRegistry,
} from "@corvo/qa-engine";
import { ClaudeCodeRuntime, CodexRuntime, PiRuntime } from "@corvo/qa-agents";
import { FileReplayCache, FileRunStore, FixedLeasePool, LocalCredentialResolver } from "./adapters";
import { ClassifyingRuns, lastPassedDiff } from "./classify-runs";
import { ModelClassifier } from "./classification-model";
import { IndependentModelCaller } from "./independent-model";
import { loadReplayImage } from "./replay-image";
import { leaseChildEnvironment } from "./adapters/lease-transaction";
import { runDirectory } from "./adapters/local-files";
import { HookRegistry } from "./hooks/registry";
import { readConsumerManifest } from "./hooks/consumer";
import { FileHookRunner } from "./hooks/runner";
import { HttpStageClient } from "./http-stage-client";
import { LocalHostExecutor, type LocalHostExecutorOptions } from "./local-host-executor";
import { E2bExecutor } from "./adapters/e2b-executor";
import { createQaE2bClient, e2bConfig, type QaE2bClient } from "./adapters/e2b-client";
import { systemSecretValues } from "./system-config";

import { openaiApiKeyPresets, modelPresets } from "@corvo/qa-engine/model-settings";
import { AsyncLocalStorage } from "node:async_hooks";
import { tariffs, AttemptLedger } from "./model-budget/ledger";
import { openBudgetProxy, prepareBudgetRoutes } from "./model-budget/proxy";

export class FlowStatusWriteError extends Error {
  constructor(
    readonly result: Awaited<ReturnType<typeof runFlow>> & {
      category: import("@corvo/qa-engine/protocol").FailureCategory | null;
      taxonomy?: import("@corvo/qa-engine/protocol").TaxonomyIdentity;
    }
  ) {
    super(
      "Raw execution completed; quarantine metadata was not saved. Check QA PostgreSQL connectivity and applied migrations"
    );
  }
}

export interface EngineAdapters {
  flowStatus?: FlowStatusStore;
  notifier?: Notifier;
  classificationOwners?: { flowOwner: string; areaOwner: string };
  classifier?: Classifier;
  classificationScope?: ProjectClassificationRegistry;
  classifications?: ClassificationStore;
  targetRevision?: () => Promise<string | null>;
  onClassified?: (
    runId: string,
    classification: import("@corvo/qa-engine/protocol").Classification,
    verdict: "failed" | "error"
  ) => Promise<void>;
  e2bClient?: QaE2bClient;
  onStage?: (runId: string, handle: StageHandle) => Promise<void>;
  stageRuntime?: (handle: StageHandle, runtime: AgentRuntime) => AgentRuntime;
  judge?: Judge;
  reviewer?: Reviewer;
  executor?: Executor;
  runtime?: AgentRuntime;
  healRuntime?: AgentRuntime;
  credentials?: CredentialResolver;
  runStore?: RunStore;
  runHistory?: RunHistory;
  replayCache?: ReplayCache;
  leases?: LeasePool;
  hooks?: HookRunner;
  connectStage?: (handle: StageHandle) => StageClient;
}
export interface EngineOptions extends EngineAdapters {
  budgetPrices?: string;
  budgetRoutes?: Awaited<ReturnType<typeof prepareBudgetRoutes>>;
  onBudget?: (id: string, summary: ModelBudgetSummary) => void;
  billing?: "metered" | "subscription";
  runId?: string;
  // SHA-256 of the flow file, recorded with a draft's first run so accept can detect later edits.
  flowRevision?: string;
  visualBaseline?: { caseId: string; environment: string };
  quarantine?: QuarantinePolicy;
  quarantineCaseId?: string;
  quarantineTarget?: string;
  onCleanup?: ConductorDeps["onCleanup"];
  placement?: "local-host" | "e2b";
  agentAt?: AgentPlacement;
  origin?: "cli" | "server";
  // Trusted assembly only: enable host code and public env metadata from this root.
  allowConsumerHooks?: boolean;
  consumerPublicEnv?: readonly string[];
  model?: string;
  modelAccess?: "login" | "env";
  modelCredentials?: ModelAccess;
  healCredentials?: ModelAccess;
  e2b?: { projectId: string; batchId: string; budgetMs: number; imageTag: string };
  redactor?: SecretRedactor;
  classifierConfig?: QaConfig["classifier"];
  judgeConfig?: JudgeConfig;
  reviewerConfig?: ReviewerConfig;
  batchId?: string;
  root: string;
  target: { url: string; revision?: string };
  brief: ConductorDeps["brief"];
  stage?: LocalHostExecutorOptions;
  env?: NodeJS.ProcessEnv;
  subscriptionToken?: string;
  runtimeId?: "claude-code" | "codex";
  retries?: 0 | 1;
  level?: ConductorDeps["level"];
  replay?: "off";
  heal?: QaConfig["heal"];
  principalId?: string;
  // Registry the plan was compiled with, for program steps on custom surfaces and tools.
  providers?: ProviderRegistry;
}

// Studio masks the same private values before it shows resources.
export { privateEnvSecrets };

function modelSecrets(access?: ModelAccess): string[] {
  if (access?.mode !== "env") return [];
  return Object.entries(access.env)
    .filter(([name]) => /_(?:KEY|TOKEN)$/.test(name))
    .map(([, value]) => value);
}

// Resolve every configured local role before provisioning; attempts keep this price snapshot.
export async function preparePlanBudget(
  usd: number | undefined,
  options: Pick<
    EngineOptions,
    | "model"
    | "modelAccess"
    | "modelCredentials"
    | "healCredentials"
    | "heal"
    | "judgeConfig"
    | "reviewerConfig"
    | "classifierConfig"
    | "placement"
    | "origin"
    | "agentAt"
    | "credentials"
    | "budgetPrices"
  >
) {
  if (usd === undefined) throw new Error("Hard budget requires budget.usd");
  new AttemptLedger(usd);
  if (options.modelAccess !== "env")
    throw new Error(
      "A USD hard limit does not apply to subscription login. Select API key authentication for hard budgets."
    );
  const primary = options.modelCredentials,
    heal = options.healCredentials;
  if (
    options.origin === "server" ||
    options.placement === "e2b" ||
    options.agentAt !== "host" ||
    options.credentials ||
    primary?.mode !== "env" ||
    (heal && heal.mode !== "env")
  )
    throw new Error("Hard budgets require local host agents with explicit API keys");
  const prices = tariffs(options.budgetPrices);
  const provider = primary.env.OPENAI_API_KEY ? "openai" : "anthropic";
  const actor = options.model ?? (provider === "openai" ? openaiApiKeyPresets[0] : undefined);
  const roles = [
    { role: "actor", model: actor, provider },
    { role: "judge", model: options.judgeConfig?.localModel?.[provider] ?? actor, provider },
    { role: "reviewer", model: options.reviewerConfig?.localModel?.[provider] ?? actor, provider },
    {
      role: "classifier",
      model: options.classifierConfig?.localModel?.[provider] ?? actor,
      provider,
    },
    {
      role: "heal",
      model: options.heal?.model ?? (heal ? undefined : actor),
      provider: heal ? (heal.env.OPENAI_API_KEY ? "openai" : "anthropic") : provider,
    },
  ];
  const errors = roles.filter(
    ({ provider, model }) =>
      !model ||
      (provider === "anthropic" && modelPresets.anthropic.some((alias) => alias === model)) ||
      prices.filter((p) => p.model === model && p.provider === provider).length !== 1
  );
  if (errors.length)
    throw new Error(
      "Configure the exact HTTP model ID and one matching QA_BUDGET_PRICES entry for " +
        errors
          .map(({ role, model }) => role + " (" + (model ?? "runtime default") + ")")
          .join(", ") +
        ". Claude CLI aliases require a concrete model ID."
    );
  for (const { provider, model } of roles.filter((r) =>
    r.role === "judge"
      ? options.judgeConfig?.screenshots !== false
      : r.role === "reviewer" && options.reviewerConfig?.screenshots !== false
  )) {
    if (!prices.find((p) => p.provider === provider && p.model === model)?.max_image_tokens) {
      console.warn(
        `Configure max_image_tokens for ${model} to allow assessment screenshots in hard budget mode.`
      );
      break;
    }
  }
  return prepareBudgetRoutes(
    prices,
    heal ? [primary, heal] : [primary],
    heal
      ? [
          new Set(roles.filter((r) => r.role !== "heal").map((r) => r.model)),
          new Set([roles.at(-1)?.model]),
        ]
      : [new Set(roles.map((r) => r.model))]
  );
}

export function createEngine(options: EngineOptions) {
  const modelAccess = options.modelAccess ?? (options.origin === "server" ? "env" : "login");
  const agentAt = selectAgentPlacement({
    stage: options.placement ?? "local-host",
    origin: options.origin ?? "cli",
    requested: options.agentAt,
    modelAccess,
  });
  if (
    (agentAt === "stage" || options.origin === "server") &&
    [
      options.runtime?.id ?? options.runtimeId,
      options.healRuntime?.id ?? options.heal?.runtime,
    ].includes("codex")
  )
    throw new Error("Codex requires a local host agent");
  let activeHandle: StageHandle | undefined;
  if (options.runId && options.retries !== 0)
    throw new Error("A supplied run ID requires queue-managed retries");
  const allowConsumerHooks = options.allowConsumerHooks ?? options.origin !== "server";
  const publicEnv =
    options.consumerPublicEnv ??
    (allowConsumerHooks ? (readConsumerManifest(options.root)?.publicEnv ?? []) : []);
  const redactor = options.redactor ?? new SecretRedactor();
  const stageSecrets = [
    ...(options.stage?.redactions ?? []),
    ...systemSecretValues(options.stage?.systems),
    ...Object.values(options.stage?.email ?? {}),
    options.stage?.discord?.botToken ?? "",
    options.stage?.page?.access?.clientId ?? "",
    options.stage?.page?.access?.clientSecret ?? "",
    ...Object.values(options.stage?.page?.accessHeaders?.headers ?? {}),
  ].filter(Boolean);
  redactor.add([
    ...modelSecrets(options.modelCredentials),
    ...modelSecrets(options.healCredentials),
    ...privateEnvSecrets(options.env ?? {}, publicEnv),
    options.subscriptionToken ?? "",
    ...stageSecrets,
  ]);
  const runtime =
    options.runtime ??
    (options.runtimeId === "codex" ? new CodexRuntime() : new ClaudeCodeRuntime());
  const provider = (options.runtimeId ?? runtime.id) === "codex" ? "openai" : "anthropic";
  type Proxy = Awaited<ReturnType<typeof openBudgetProxy>>;
  type Accounts = Map<string, { proxy: Proxy; created: boolean }>;
  let requiresBudgetContext = false;
  const account = new AsyncLocalStorage<
    | {
        attempts: Accounts;
        routes: Awaited<ReturnType<typeof prepareBudgetRoutes>>;
        current?: Proxy;
      }
    | "reported"
  >();
  const localAccess = (heal = false) => {
    const scope = account.getStore();
    if (!scope && requiresBudgetContext) throw new Error("Attempt budget context is unavailable");
    if (!scope || scope === "reported")
      return (heal && options.healCredentials) || options.modelCredentials;
    if (!scope.current) throw new Error("Attempt budget is unavailable");
    return (heal && scope.current.access[1]) || scope.current.access[0];
  };
  const credentials = options.credentials ?? new LocalCredentialResolver();
  const observation: ExecutionObservation = {
    runtime: null,
    modelAccess: null,
    credentialSource: null,
    placement: null,
    capabilities: null,
  };
  const visualBaseline = options.visualBaseline;
  const flowRevision = options.flowRevision;
  const stageOptions = { ...options.stage, redactions: stageSecrets };
  const e2b =
    options.placement === "e2b" && !options.executor
      ? new E2bExecutor({
          ...requiredE2bOptions(options),
          client: options.e2bClient ?? createQaE2bClient(e2bConfig(process.env).apiKey),
          stage: stageOptions,
        })
      : undefined;
  const executor = options.executor ?? e2b ?? new LocalHostExecutor(stageOptions);
  const wrapRuntime = (runtime: AgentRuntime, observe = true): AgentRuntime => ({
    id: runtime.id,
    async start(start, signal) {
      const access = await credentials.resolve({
        runtime: runtime.id,
        actor: start.actor,
        access:
          runtime.id === "pi"
            ? localAccess(true)
            : modelAccess === "env"
              ? localAccess()
              : runtime.id !== "codex" && options.subscriptionToken
                ? { mode: "env", env: { CLAUDE_CODE_OAUTH_TOKEN: options.subscriptionToken } }
                : { mode: "inherit-login" },
      });
      if (access.mode === "env") {
        redactor.add(modelSecrets(access));
      }
      const selectedRuntime =
        agentAt === "stage"
          ? activeHandle &&
            (options.stageRuntime?.(activeHandle, runtime) ??
              e2b?.agentRuntime(activeHandle, runtime.id))
          : runtime;
      if (!selectedRuntime) throw new Error("Stage agent transport unavailable");
      const session = await selectedRuntime.start(
        {
          ...start,
          model:
            start.model ??
            (runtime.id === (options.runtime?.id ?? options.runtimeId ?? "claude-code")
              ? options.model
              : undefined),
          access,
        },
        signal
      );
      if (observe) {
        observation.runtime =
          runtime.id === "claude-code" || runtime.id === "codex" || runtime.id === "scripted"
            ? runtime.id
            : null;
        observation.modelAccess = modelAccess;
        observation.credentialSource =
          modelAccess === "env"
            ? "model-env"
            : access.mode === "env"
              ? "subscription-token"
              : "local-login";
      }
      return session;
    },
  });
  const scope =
    options.classificationScope ??
    (options.runStore instanceof FileRunStore
      ? options.runStore.classificationScope
      : loadClassificationRegistry().forProject("local"));
  const physicalStore = options.runStore ?? new FileRunStore(options.root, scope);
  const history =
    options.runHistory ??
    (physicalStore.listRuns ? { listRuns: physicalStore.listRuns.bind(physicalStore) } : undefined);
  const classifications =
    options.classifications ?? (physicalStore instanceof FileRunStore ? physicalStore : undefined);
  const captures = new Map<string, AttemptAuditCapture>();
  const views = new Map<string, Awaited<ReturnType<StageClient["openView"]>>[]>();
  const store: RunStore = {
    async createRun(run) {
      activeHandle = undefined;
      observation.runtime = null;
      observation.placement = null;
      observation.credentialSource = null;
      observation.modelAccess = null;
      await physicalStore.createRun(run);
      const scope = account.getStore();
      const entry = scope && scope !== "reported" ? scope.attempts.get(run.id) : undefined;
      if (entry) entry.created = true;
      captures.set(run.id, new AttemptAuditCapture());
      views.set(run.id, []);
    },
    async appendEvents(id, events) {
      await physicalStore.appendEvents(id, events);
      captures.get(id)?.record(events);
    },
    async finishRun(id, result) {
      const audit = captures.get(id)?.document();
      const opened = views.get(id) ?? [];
      const replay = opened.length
        ? await new ReplayReader(options.root, `runs/${id}/stage/`).manifest().catch(() => null)
        : null;
      const environment = {
        image: {
          template: activeHandle?.image?.template ?? null,
          digest: activeHandle?.image?.digest ?? null,
        },
        runtime: observation.runtime,
        views: opened.map(({ view, viewport, browser, device }) => ({
          view,
          viewport: viewport ?? null,
          browser:
            browser ?? replay?.views.find((recording) => recording.view === view)?.browser ?? null,
          device: device ?? null,
        })),
      };
      const browserViews = opened.flatMap(({ actor, view, browserSettings }) =>
        browserSettings
          ? [
              {
                actor,
                view,
                device: { ...browserSettings, userAgent: redactor.text(browserSettings.userAgent) },
              },
            ]
          : []
      );
      await physicalStore.finishRun(id, {
        ...result,
        ...(browserViews.length > 0 && { browserViews }),
        ...(audit && { attemptAudit: redactor.json({ ...audit, environment }) }),
      });
      captures.delete(id);
      views.delete(id);
    },
    recordClassifierUsage: physicalStore.recordClassifierUsage?.bind(physicalStore),
  };
  const pendingNotifications: BatchSummary["runs"][number][] = [];
  const classifying = classifications
    ? new ClassifyingRuns({
        store,
        classifications,
        scope,
        redactor,
        classifierForAttempt: (id, classifier) => {
          const scope = account.getStore();
          if (!scope && requiresBudgetContext)
            throw new Error("Classifier attempt budget is unavailable");
          if (!scope || scope === "reported") return classifier;
          const current = scope.attempts.get(id)?.proxy;
          if (!current) throw new Error("Classifier attempt budget is unavailable");
          return {
            version: classifier.version,
            classify: (...args) =>
              account.run({ ...scope, current }, () => classifier.classify(...args)),
          };
        },
        classifier:
          options.classifier ??
          new ModelClassifier(
            new IndependentModelCaller({
              credentials,
              runtime,
              redactor,
              purpose: "classifier",
              model: options.classifierConfig?.model,
              localModel: options.classifierConfig?.localModel?.[provider] ?? options.model,
              subscriptionToken: options.subscriptionToken,
              get localAccess() {
                return modelAccess === "env" ? localAccess() : undefined;
              },
              requireTeam: options.origin === "server",
            }),
            {
              ...options.classifierConfig,
              modelVersion:
                options.origin === "server"
                  ? options.classifierConfig?.model
                  : (options.classifierConfig?.localModel?.[provider] ?? options.model),
              scope,
              redactor,
            }
          ),
        diff: async (flow) => {
          let reason = "Run store has no classification history reader; inject runHistory";
          const gitDiff = history
            ? await lastPassedDiff({
                root: options.root,
                runs: history,
                flow,
                target: options.target.url,
                revision: options.target.revision,
                modelKeys: [
                  ...modelSecrets(options.modelCredentials),
                  ...modelSecrets(options.healCredentials),
                ],
                sourceFiles: options.classifierConfig?.sourceFiles,
                redactor,
                onUnavailable: (value) => {
                  reason = value;
                },
              })
            : null;
          return { gitDiff, reason };
        },
        targetRevision: options.targetRevision,
        onClassified: async (runId, classification, verdict, errorReason) => {
          await options.onClassified?.(runId, classification, verdict);
          pendingNotifications.push({
            runId,
            verdict,
            classification,
            ...(errorReason && { errorReason }),
            ...options.classificationOwners,
          });
        },
      })
    : undefined;
  const healRuntime =
    options.healRuntime ??
    (options.heal?.runtime
      ? options.heal.runtime === "codex"
        ? new CodexRuntime()
        : options.heal.runtime === "pi"
          ? new PiRuntime()
          : new ClaudeCodeRuntime()
      : runtime);
  const deps: ConductorDeps = {
    billing: options.billing ?? (modelAccess === "env" ? "metered" : "subscription"),
    withHardBudget: async (id, usd, run, onDenied) => {
      const scope = account.getStore();
      if (!scope || scope === "reported") throw new Error("Attempt budget is unavailable");
      const proxy = await openBudgetProxy(usd, scope.routes, onDenied);
      scope.attempts.set(id, { proxy, created: false });
      for (const access of proxy.access) redactor.add(modelSecrets(access));
      return leaseChildEnvironment.run({ PATH: process.env.PATH }, () =>
        account.run({ ...scope, current: proxy }, run)
      );
    },
    healBilling: healRuntime.id === "pi" ? "metered" : undefined,
    executor: {
      async provision(spec, signal) {
        const handle = await executor.provision(spec, signal);
        activeHandle = handle;
        try {
          await options.onStage?.(spec.runId, handle);
        } catch (error) {
          await handle.asyncDispose();
          throw error;
        }
        redactor.add([
          handle.conductorToken,
          ...Object.values(handle.actorTokens),
          handle.screenAccess?.token ?? "",
        ]);
        observation.placement = handle.placement;
        return handle;
      },
    },
    runtime: wrapRuntime(runtime),
    healRuntime: wrapRuntime(healRuntime, false),
    healModel: options.heal?.model,
    healModelAccess: healRuntime.id === "pi" ? "env" : modelAccess,
    principalId: options.principalId,
    providers: options.providers,
    store: classifying?.store ?? store,
    onCleanup: options.onCleanup,
    judge:
      options.judge ??
      new ModelJudge(
        new IndependentModelCaller({
          credentials,
          runtime,
          redactor,
          model: options.judgeConfig?.model,
          localModel: options.judgeConfig?.localModel?.[provider] ?? options.model,
          subscriptionToken: options.subscriptionToken,
          get localAccess() {
            return modelAccess === "env" ? localAccess() : undefined;
          },
          requireTeam: options.origin === "server",
        }),
        { ...options.judgeConfig, redactor }
      ),
    judgeTimeoutMs: (options.judgeConfig?.timeoutMs ?? 60_000) + 5000,
    judgeScreenshots: options.judgeConfig?.screenshots !== false,
    reviewer:
      options.reviewer ??
      new ModelReviewer(
        new IndependentModelCaller({
          credentials,
          runtime,
          redactor,
          purpose: "reviewer",
          model: options.reviewerConfig?.model,
          localModel: options.reviewerConfig?.localModel?.[provider] ?? options.model,
          subscriptionToken: options.subscriptionToken,
          get localAccess() {
            return modelAccess === "env" ? localAccess() : undefined;
          },
          requireTeam: options.origin === "server",
        }),
        { ...options.reviewerConfig, redactor }
      ),
    reviewerTimeoutMs: (options.reviewerConfig?.timeoutMs ?? 60_000) + 5000,
    reviewerScreenshots: options.reviewerConfig?.screenshots !== false,
    replay: options.replay,
    replayImage: (runId, crop) => loadReplayImage(options.root, runId, crop),
    replayCache: options.replayCache ?? new FileReplayCache(options.root, redactor),
    leases: options.leases ?? new FixedLeasePool(options.root),
    hooks:
      options.hooks ??
      new FileHookRunner({
        root: options.root,
        registry: allowConsumerHooks ? undefined : new HookRegistry(),
        hostEnv: options.env,
      }),
    connectStage: (handle) =>
      options.connectStage?.(handle) ?? e2b?.connectStage(handle) ?? new HttpStageClient(handle),
    ...(visualBaseline &&
      flowRevision && {
        visualBaseline: ({ attemptId, check, device }, signal) =>
          readVisualBaseline(
            options.root,
            {
              attemptId,
              key: { ...visualBaseline, caseRevision: flowRevision, check, device },
            },
            signal
          ),
      }),
    onViewOpened: (id, view) => views.get(id)?.push(view),
    onUsage: (id, role, usage, context) => captures.get(id)?.recordUsage(role, usage, context),
    placement: options.placement ?? "local-host",
    clock: { now: Date.now, monotonic: () => performance.now() },
    ids: {
      next: (prefix) =>
        prefix === "run" && options.runId ? options.runId : `${prefix}_${randomUUID()}`,
    },
    target: options.target,
    brief: options.brief,
    artifacts: (id) => ({ type: "directory", path: join(runDirectory(options.root, id), "stage") }),
    retries: options.retries,
    level: options.level,
    secrets: [
      ...privateEnvSecrets(options.env ?? {}, publicEnv),
      options.subscriptionToken,
      ...systemSecretValues(options.stage?.systems),
    ].filter((value): value is string => !!value),
    redactor,
    stageSecrets,
  };
  return {
    observation,
    run: async (plan: ExecutionPlan, signal?: AbortSignal) => {
      const attempts: Accounts = new Map();
      const scope =
        plan.budget?.enforcement === "hard"
          ? {
              attempts,
              routes:
                options.budgetRoutes ??
                (await preparePlanBudget(plan.budget.usd, { ...options, modelAccess, agentAt })),
            }
          : "reported";
      if (scope !== "reported") requiresBudgetContext = true;
      let result: Awaited<ReturnType<typeof runFlow>>;
      try {
        result = await account.run(scope, async () => {
          const execution = await runFlow(plan, deps, signal);
          await classifying?.finish(plan.key, execution, signal);
          return execution;
        });
      } finally {
        await Promise.all([...attempts.values()].map(({ proxy }) => proxy.close()));
        for (const [id, { proxy, created }] of attempts) {
          const summary = proxy.ledger.snapshot();
          options.onBudget?.(id, summary);
          if (created)
            try {
              await physicalStore.recordBudget?.(id, summary);
            } catch {
              console.warn(
                `Could not persist the model budget for attempt ${id}; see the CLI summary.`
              );
            }
        }
      }
      for (const run of result.runs) {
        const entry = attempts.get(run.runId);
        if (entry && run.usage)
          run.usage = withModelBudget(run.usage, entry.proxy.ledger.snapshot());
      }
      const records = await Promise.all(
        result.runs.map((run) => classifications?.getClassification(run.runId))
      );
      const observed = records.find((record) => record?.classification?.flakiness === "observed");
      const effective = (observed ?? records.findLast((record) => record?.classification))
        ?.classification;
      const category = effective?.category ?? null;
      const taxonomy = effective?.taxonomy;
      let state: Awaited<ReturnType<FlowStatusStore["record"]>> | undefined;
      try {
        state = await options.flowStatus?.record({
          flow: plan.key,
          executionId: result.runId,
          verdict: result.verdict,
          category,
          flakiness: effective?.flakiness,
          owner: options.classificationOwners?.flowOwner,
          ...(options.flowRevision && { revision: options.flowRevision }),
          quarantine: {
            policy: options.quarantine,
            caseId: options.quarantineCaseId,
            target: options.quarantineTarget,
          },
        });
      } catch {
        throw new FlowStatusWriteError({ ...result, category, taxonomy });
      }
      if (!state?.quarantined)
        for (const run of pendingNotifications.splice(0)) {
          try {
            await options.notifier?.notify({
              batchId: options.batchId ?? result.runId,
              runs: [run],
            });
          } catch {
            console.warn("QA classification notification failed");
          }
        }
      pendingNotifications.length = 0;
      return {
        ...result,
        category,
        taxonomy,
        quarantined: state?.quarantined ?? false,
        lifecycle: state?.status,
      };
    },
  };
}

function requiredE2bOptions(options: EngineOptions) {
  if (!options.e2b)
    throw new Error("QA E2B execution requires project, batch, template and budget configuration");
  return options.e2b;
}
