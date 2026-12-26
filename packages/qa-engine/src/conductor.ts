import { measureUsage } from "./measure-usage";
import { hasAgentReviewFailure, incompleteReview, reviewerVerdict } from "./reviewer";
import { prepareVisualEvidence, evidenceImageCount } from "./visual-evidence";
import { MAX_ASSESSMENT_IMAGES } from "./protocol";
import { reviewerResultSchema } from "./protocol";
import { StaleLeaseError } from "./stale-lease";
import {
  normalizeActions,
  composeHealedCommands,
  cacheContainsPrivateData,
  replayTargetOriginHash,
  replayCacheEntrySchema,
  replayCacheKey,
  type ReplayCache,
  type ReplayCommand,
  type ReplayCacheEntry,
} from "./replay-cache";
import { invariantConditions } from "./invariant-conditions";
import {
  observationToolNames,
  webToolNames,
  screenToolNames,
  telegramToolNames,
  discordToolNames,
  emailToolNames,
} from "./protocol/tools";
import {
  replaySecretsAllowed,
  hasReplaySecretReference,
  type ReplayRequest,
} from "./protocol/cached-replay";
import { compile } from "./compile";
import { parseFlow } from "./flow";
import {
  executeProgram,
  ProgramStepError,
  ProgramToolError,
  type ProgramStep,
  type TogetherCall,
} from "./program-flow";
import { emailLease } from "./email-lease";
import { telegramLease } from "./telegram-lease";
import { agentBriefHash, buildAgentSystem, buildStepInstruction } from "./agent-brief";
import type { CompiledStep, ExecutionLane, ExecutionPlan } from "./execution-plan";
import type {
  Judge,
  Reviewer,
  AgentEvent,
  AgentRuntime,
  AgentSession,
  Clock,
  Executor,
  HookContext,
  HookRunner,
  HookResult,
  IdGen,
  Lease,
  LeasePool,
  Placement,
  RunStore,
  StageClient,
  StageHandle,
} from "./ports";
import type {
  Condition,
  JsonObject,
  ExpectResult,
  RunEvent,
  FlushArtifactsRequest,
  JudgeResult,
  EvidenceBundle,
  ReviewEvidence,
  ReviewerResult,
  Verdict,
  Usage,
  RunUsage,
  LeaseFailure,
  StageClock,
} from "./protocol";
import { credentialSecrets, RESOURCE_KINDS, leaseVariables, runMarker } from "./lease-variables";
import { StageRecorder } from "./recorded-stage";
import { measureStageClock } from "./stage-clock";
import { Together, TogetherTimeoutError } from "./together";
import { DeadlockError, LaneScheduler } from "./lane-scheduler";
import { RunLog, SecretRedactor, StageEventPump } from "./run-log";
import {
  createRunState,
  transitionRun,
  type CleanupAction,
  type CleanupFailure,
  type RunEventInput,
  type RunState,
} from "./run-state";
import { createStepState, transitionStep, type StepState } from "./step-state";
import { StepEvidence } from "./step-evidence";
import { unsupportedWebStorage, type VisualInput, type ObservedWebDevice } from "./protocol/web";
import { resultEvidenceSchema, type ResultEvidence } from "./protocol/result-trace";

export const DEFAULT_STEP_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_EVENT_GRACE_MS = 1_000;
const DEFAULT_STOP_TIMEOUT_MS = 30_000;
const DEFAULT_CACHE_WRITE_TIMEOUT_MS = 1_000;
const DEFAULT_ACTION_EVENTS_TIMEOUT_MS = 10_000;
const STAGE_CLOCK_TIMEOUT_MS = 5_000;
const MAX_ACTION_DELIVERY_DIAGNOSTIC_CALLS = 10;
const DEFAULT_WAIT_FOR_POLL_MS = 1_000;
const PROGRAM_VIEW_TOOLS: readonly string[] = [
  ...observationToolNames.filter((name) => name !== "view_list"),
  ...webToolNames,
  ...screenToolNames,
  ...telegramToolNames,
  ...discordToolNames,
  ...emailToolNames,
];
// Views the stage opens as pages; other surfaces get their own view drivers later.
const PAGE_SURFACES = new Set(["web"]);
const PROGRESS = new Set<RunEventInput["type"]>([
  "start",
  "stage_ready",
  "lease_acquired",
  "setup_done",
  "steps_done",
  "tick",
]);

export interface ConductorDeps {
  recordPlaywright?: boolean;
  withHardBudget?(
    runId: string,
    usd: number,
    run: () => Promise<AttemptRecord>,
    onDenied: (message: string) => void
  ): Promise<AttemptRecord>;
  billing?: "metered" | "subscription";
  healBilling?: "metered" | "subscription";
  judge?: Judge;
  judgeTimeoutMs?: number;
  judgeScreenshots?: boolean;
  reviewer?: Reviewer;
  reviewerTimeoutMs?: number;
  reviewerScreenshots?: boolean;
  executor: Executor;
  placement: Placement;
  connectStage(handle: StageHandle): StageClient;
  visualBaseline?(
    input: { attemptId: string; check: string; device: ObservedWebDevice },
    signal: AbortSignal
  ): Promise<VisualInput>;
  onViewOpened?(runId: string, view: Awaited<ReturnType<StageClient["openView"]>>): void;
  onUsage?(
    runId: string,
    source: "main" | "heal" | "judge" | "reviewer",
    usage: Usage,
    context: { actor: string; step?: string }
  ): void;
  leases: LeasePool;
  runtime: AgentRuntime;
  healRuntime?: AgentRuntime;
  healModel?: string;
  healModelAccess?: "login" | "env";
  principalId?: string;
  hooks: HookRunner;
  store: RunStore;
  // Synchronous cleanup evidence must survive a later event/result write failure.
  onCleanup?(runId: string, confirmed: boolean): void;
  clock: Clock;
  ids: IdGen;
  // Base URL that relative view `start` paths resolve against.
  target: { url: string };
  brief: { qaMd: string; personas?: Readonly<Record<string, string>> };
  artifacts(runId: string): FlushArtifactsRequest["destination"];
  level?: CompiledStep["level"];
  retries?: 0 | 1;
  stepTimeoutMs?: number;
  // How long to wait for stage events: agent actions before a step finishes, and the
  // stream's tail after the run's last stage call.
  eventGraceMs?: number;
  // How long the stage may take to deliver a finished turn's agent actions. Each tool call
  // must produce one agent action event; a step whose actions do not arrive fails.
  actionEventsTimeoutMs?: number;
  // How long interrupted work may take to stop before teardown runs anyway.
  stopTimeoutMs?: number;
  // Pause between stage checks of a wait_for condition that does not hold yet.
  waitForPollMs?: number;
  // Secret values adapters know of, such as model credentials. Stage tokens are added
  // automatically; both are replaced before anything reaches the run store.
  secrets?: readonly string[];
  redactor?: SecretRedactor;
  // Only credentials the stage actually handles; host/model secrets stay in redactor.
  stageSecrets?: readonly string[];
  replayCache?: ReplayCache;
  replay?: "off";
  replayImage?(runId: string, crop: string): Promise<string | undefined>;
  // Total best-effort wait after resources are released, outside the run budget.
  cacheWriteTimeoutMs?: number;
}
export interface AttemptRecord {
  usage?: RunUsage;
  errorReason?: "budget";
  infrastructureFailure?: "provisioning" | "leasing" | "setup" | "lease-expired";
  runId: string;
  attempt: 1 | 2;
  verdict: Verdict;
  retryOf?: string;
  reason?: string;
  cleanupErrors: readonly CleanupFailure[];
}
export interface FlowResult {
  runId: string;
  verdict: Verdict;
  runs: AttemptRecord[];
}

// Runs a compiled plan's user lanes concurrently. A failed first attempt is retried once with
// a fresh stage and leases; each attempt is its own stored run, the retry pointing at the first.
export async function runFlow(
  plan: ExecutionPlan,
  deps: ConductorDeps,
  signal?: AbortSignal
): Promise<FlowResult> {
  const lanes = userLanes(plan);
  const timeoutMs = plan.budget?.minutes === undefined ? undefined : plan.budget.minutes * 60_000;
  let state = createRunState({ now: deps.clock.now(), timeoutMs, retries: deps.retries });
  const runs: AttemptRecord[] = [];
  while (state.phase !== "finished") {
    const attempt = new Attempt(plan, lanes, deps, state, runs.at(-1)?.runId);
    let record: AttemptRecord;
    if (plan.budget?.enforcement === "hard") {
      if (!deps.withHardBudget || plan.budget.usd === undefined)
        throw new Error("Hard budget requires budget.usd and a supported local API key runtime");
      record = await deps.withHardBudget(
        attempt.runId,
        plan.budget.usd,
        () => attempt.run(signal),
        (message) => {
          // A deferred classifier can exhaust this account after the attempt has finished.
          if (record) record.errorReason = "budget";
          else attempt.budgetDenied(message);
        }
      );
    } else record = await attempt.run(signal);
    runs.push(record);
    state = attempt.state;
  }
  return { runId: runs.at(-1)!.runId, verdict: state.verdict, runs };
}

function isVisualCheck(condition: Condition): boolean {
  return condition.type === "web.visual";
}

function userLanes(plan: ExecutionPlan): ExecutionLane[] {
  const problems: string[] = [];
  const users = plan.lanes.filter((lane) => lane.kind === "user");
  if (users.length === 0) problems.push("plan has no user lane");
  for (const lane of plan.lanes) {
    if (lane.kind === "system" && lane.steps.length > 0)
      problems.push(`system actor ${lane.actor} has steps`);
    for (const step of lane.steps)
      if (step.run !== undefined) problems.push(`step ${step.id} uses run`);
  }
  if (problems.length > 0)
    throw new Error(`Unsupported plan for the conductor: ${problems.join("; ")}`);
  return users;
}

// A view several lanes declare is opened once per actor, under the actor's name.
function stageViewIds(lanes: readonly ExecutionLane[]): (actor: string, view: string) => string {
  const counts = new Map<string, number>();
  for (const lane of lanes)
    for (const view of lane.views) counts.set(view, (counts.get(view) ?? 0) + 1);
  return (actor, view) => ((counts.get(view) ?? 0) > 1 ? `${actor}.${view}` : view);
}

type TurnEnd = Extract<AgentEvent, { kind: "turn_end" }>;
interface CacheWrite {
  actor: string;
  step: string;
  status: "pending" | "saved" | "failed";
}

class Interrupt extends Error {
  constructor(
    readonly type: "cancel" | "timeout" | "budget",
    message: string
  ) {
    super(message);
  }
}

// Why a wait for resources ended without a lease; the error text itself stays in the run's reason.
function leaseFailure(error: unknown): LeaseFailure {
  if (error instanceof Interrupt) return error.type === "cancel" ? "canceled" : error.type;
  return error instanceof Error && error.message.startsWith("lease-timeout") ? "timeout" : "error";
}

class Attempt {
  state: RunState;
  readonly runId: string;
  private readonly marker: string;
  private leaseTimer?: ReturnType<typeof setTimeout>;
  private infrastructureFailure?: AttemptRecord["infrastructureFailure"];
  private readonly leaseDeadline = new AbortController();
  private readonly attempt: 1 | 2;
  private readonly startedAt: number;
  private stageClock: "measuring" | "settled" | undefined;
  private readonly clockMeasurement = new AbortController();
  private readonly log: RunLog;
  private readonly controller = new AbortController();
  // Work cancellation must leave a provisioned stage alive for teardown and artifact flush.
  private readonly stageLifetime = new AbortController();
  private readonly redactor: SecretRedactor;
  private readonly stageRedactor = new SecretRedactor();
  // Port calls that have not settled; interrupted ones must stop before teardown.
  private readonly active = new Set<Promise<unknown>>();
  // Cache I/O must not consume execution budget or hold stage/lease cleanup open.
  private readonly cacheWrites = new Map<Promise<void>, CacheWrite>();
  private handle?: StageHandle;
  private stage?: StageClient;
  private hookStage?: StageClient;
  private pump?: StageEventPump;
  private readonly sessions = new Map<
    string,
    { session: AgentSession; level: CompiledStep["level"]; healing: boolean }
  >();
  // Sessions that arrived after their start was interrupted; dispose_stage closes them.
  private readonly strays = new Set<AgentSession>();
  private cleanedUp = false;
  private currentAction?: CleanupAction;
  // Releases of resources that arrived after their cleanup action ran; later actions drain them.
  private readonly lateReleases = new Set<Promise<void>>();
  private readonly lateFailures: string[] = [];
  private readonly leases: Lease[] = [];
  private readonly steps: StepState[] = [];
  // The compiled steps behind `steps`, in the same order.
  private readonly executed: CompiledStep[] = [];
  private readonly stepEvidence = new Map<string, StepEvidence>();
  private readonly judgeInputs = new Map<string, { condition: string; evidence: EvidenceBundle }>();
  private readonly deterministicFailures = new Set<string>();
  private readonly judgeResults = new Map<string, JudgeResult>();
  private readonly reviewInputs = new Map<string, ReviewEvidence["steps"][number]>();
  private readonly completedReports = new Set<string>();
  private readonly discrepancies: import("./protocol").Finding[] = [];
  private readonly reviewResults: ReviewerResult[] = [];
  private reviewFinished = false;
  private setupStarted = false;
  private vars: JsonObject = {};
  // Blackboard vars each actor saved with vars_set, as the stage's action events report them.
  private readonly board = new Map<string, Map<string, string>>();
  // How many times each actor's agent wrote each var, keyed `<actor>.<name>`.
  private readonly boardWrites = new Map<string, number>();
  // Sessions that failed to close when their lanes ended; dispose_stage reports them.
  private readonly closeFailures: string[] = [];
  // Closes a step stopped waiting for, by actor; dispose_stage waits for them.
  private readonly closing = new Map<Promise<unknown>, string>();
  private readonly scheduler: LaneScheduler;
  private readonly together: Together;
  private readonly viewId: (actor: string, view: string) => string;
  private recording = false;
  private actions = 0;
  private usage: Usage = { inputTokens: 0, outputTokens: 0 };
  private budgetExceeded = false;
  private stageStartedAt?: number;
  private stageFinishedAt?: number;
  private readonly laneActions = new Map<string, number>();
  private readonly waitingTools = new Map<
    string,
    {
      calls: { id: string; tool: string }[];
      delivered: Map<string, number>;
    }
  >();
  private reason?: string;
  private blockedStep = false;
  private readonly browserDevices = new Map<string, ObservedWebDevice>();
  private readonly resultEvidence = new Map<string, ResultEvidence>();
  private readonly replayed = new Set<string>();
  private readonly replayFailures = new Map<string, { reason: string; attempted: boolean }>();
  private readonly heals = new Map<
    string,
    {
      actor: string;
      sourceVersion: number;
      mode: "auto" | "review";
      prefix?: ReplayCommand[];
      beforeShot?: { shot: string; shotMasked?: boolean };
      shot?: { shot: string; shotMasked?: boolean };
      passed?: boolean;
      entry?: ReplayCacheEntry;
    }
  >();
  private readonly pendingReviews = new Set<string>();
  private readonly cacheActions = new Map<string, RunEvent[]>();
  private readonly cacheCalls = new Map<string, { tool: string; args: JsonObject }[]>();

  constructor(
    private readonly plan: ExecutionPlan,
    private readonly lanes: readonly ExecutionLane[],
    private readonly deps: ConductorDeps,
    state: RunState,
    private readonly retryOf?: string
  ) {
    this.scheduler = new LaneScheduler(
      lanes.map((lane) => lane.actor),
      new Map([
        ...plan.lanes.flatMap((lane) => lane.steps.map((step) => [step.id, lane.actor] as const)),
        ...plan.barriers.map(
          (barrier) => [barrier.id, `together: ${barrier.actors.join(", ")}`] as const
        ),
      ])
    );
    this.together = new Together(plan.barriers, (barrier, signal) =>
      this.track(this.stage!.fire({ barrier: barrier.id, actors: barrier.actors }, signal))
    );
    this.viewId = stageViewIds(lanes);
    this.state = state;
    this.attempt = state.attempt;
    this.runId = deps.ids.next("run");
    this.marker = runMarker(this.runId);
    this.startedAt = deps.clock.now();
    this.redactor = deps.redactor ?? new SecretRedactor();
    this.redactor.add([...(deps.secrets ?? []), ...(deps.stageSecrets ?? [])]);
    this.stageRedactor.add(deps.stageSecrets ?? []);
    const elapsed = { now: () => deps.clock.monotonic?.() ?? deps.clock.now() };
    this.log = new RunLog(deps.store, this.runId, elapsed, elapsed.now(), this.redactor, (event) =>
      this.collectEvidenceEvent(event)
    );
  }

  private get signal(): AbortSignal {
    return this.controller.signal;
  }

  async run(external?: AbortSignal): Promise<AttemptRecord> {
    const { deps, plan } = this;
    if (
      deps.recordPlaywright &&
      (plan.lanes.length !== 1 ||
        Object.keys(plan.views).length !== 1 ||
        Object.values(plan.views)[0]?.surface !== "web" ||
        plan.lease ||
        plan.lanes[0]?.spec.lease ||
        plan.run ||
        plan.hooks.setup.length ||
        plan.hooks.teardown.length ||
        plan.lanes.some((lane) =>
          lane.steps.some(
            (step) =>
              !step.do ||
              step.run ||
              step.judge ||
              step.barrier ||
              step.waitFor ||
              Object.keys(step.save).length
          )
        ))
    )
      throw new Error(
        "Playwright recording requires a single public web view with agent steps and no lifecycle hooks"
      );
    await deps.store.createRun({
      id: this.runId,
      flow: plan.key,
      startedAt: this.startedAt,
      metadata: {
        attempt: this.attempt,
        ...(deps.recordPlaywright && {
          playwright: this.redactor.json({
            version: 1,
            name: plan.name,
            story: plan.story,
            start: new URL(Object.values(plan.views)[0]?.start ?? "/", deps.target.url).href,
            steps: plan.lanes.flatMap((lane) =>
              lane.steps.map((step) => ({
                id: step.id,
                instruction: step.do ?? "",
                checks: [...step.expect, ...(lane.expectAlways ?? [])],
              }))
            ),
          }),
        }),
        ...(this.retryOf !== undefined && { retryOf: this.retryOf }),
      },
    });
    this.log.conductor({
      kind: "run_phase",
      by: "conductor",
      phase: this.state.phase,
      marker: this.marker,
    });
    const cancel = () => {
      // A retry or a finished run no longer belongs to this attempt.
      if (this.state.phase === "finished" || this.state.attempt !== this.attempt) return;
      if (this.state.phase !== "cleanup")
        return this.interrupt(new Interrupt("cancel", "Run canceled"));
      // Cleanup carries on with its own operations; cancellation only decides the verdict.
      this.reason = this.reason === undefined ? "Run canceled" : `${this.reason}; Run canceled`;
      this.advance({ type: "cancel" });
    };
    external?.addEventListener("abort", cancel, { once: true });
    if (external?.aborted) cancel();
    const timeoutMs = this.state.timeoutMs;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => this.interrupt(new Interrupt("budget", `Run exceeded ${timeoutMs}ms`)),
            timeoutMs
          );
    try {
      this.advance({ type: "start" });
      await this.provision();
      this.advance({ type: "stage_ready" });
      await this.acquireLeases();
      await this.stage?.addRedactions?.({ values: [...this.stageRedactor.values()] }, this.signal);
      this.advance({ type: "lease_acquired" });
      await this.setup();
      this.advance({ type: "setup_done" });
      await this.runSteps();
      this.advance({ type: "steps_done" });
      this.signal.throwIfAborted();
      const judges = await this.judges();
      this.advance({ type: "judged", steps: this.steps, judges });
      if (this.hardDenied) this.advance({ type: "budget" });
    } catch (error) {
      if (this.state.phase !== "cleanup") {
        if (
          this.state.phase === "provisioning" ||
          this.state.phase === "leasing" ||
          this.state.phase === "setup"
        )
          this.infrastructureFailure ??= this.state.phase;
        const interrupt = this.signal.reason;
        this.reason ??= message(interrupt instanceof Interrupt ? interrupt : error);
        this.advance(interrupt instanceof Interrupt ? { type: interrupt.type } : { type: "error" });
      }
    }
    try {
      try {
        await this.review(external);
      } finally {
        clearTimeout(timer);
      }
      return await this.cleanup(external);
    } finally {
      external?.removeEventListener("abort", cancel);
    }
  }

  private recordUsage(
    usage: Usage,
    actor: string,
    step?: string,
    billing = this.deps.billing,
    source: "main" | "heal" | "judge" | "reviewer" = "main"
  ): void {
    if (this.cleanedUp) return;
    const measurement = measureUsage(usage, billing);
    billing = measurement.billing;
    const { measured, model, costUnknownReason } = measurement;
    this.deps.onUsage?.(
      this.runId,
      source,
      this.redactor.json({
        ...measured,
        billingMode: billing,
        model,
        costUnknownReason,
      }),
      { actor, step }
    );
    for (const key of [
      "inputTokens",
      "outputTokens",
      "cacheReadTokens",
      "cacheWriteTokens",
      "costUsd",
    ] as const) {
      const value = measured[key];
      if (value !== undefined) this.usage[key] = (this.usage[key] ?? 0) + value;
    }
    if (measured.costUnknown) this.usage.costUnknown = true;
    this.log.conductor({
      kind: "usage",
      by: "agent",
      actor,
      source,
      ...(billing && { billing }),
      ...(step && { step }),
      ...measured,
    });
    const limit = this.plan.budget?.enforcement === "hard" ? undefined : this.plan.budget?.usd;
    if (limit !== undefined && this.usage.costUsd !== undefined && this.usage.costUsd >= limit)
      this.interrupt(new Interrupt("budget", `Run exceeded its budget of $${limit}`));
  }

  private hardDenied = false;

  budgetDenied(message: string): void {
    if (this.cleanedUp || this.state.phase === "finished" || this.state.attempt !== this.attempt)
      return;
    this.hardDenied = true;
    this.interrupt(new Interrupt("budget", message));
  }

  private interrupt(reason: Interrupt): void {
    if (!this.signal.aborted && reason.type === "budget") {
      this.budgetExceeded = true;
      this.reason ??= reason.message;
      if (this.state.phase === "cleanup") this.advance({ type: "budget" });
    }
    if (!this.signal.aborted) this.controller.abort(reason);
    // No usable stage exists during startup; stop provisioning immediately.
    if (!this.handle) this.stageLifetime.abort(reason);
  }

  private advance(event: RunEventInput): void {
    const before = this.state.phase;
    const state = transitionRun(this.state, event, this.deps.clock.now());
    const phase = state.phase;
    this.state = state;
    // A retry returns to queued, and finishing is logged as run_finished; neither is this run's phase.
    if (phase !== before && phase !== "queued" && phase !== "finished") {
      if (phase === "cleanup") {
        // The run ends without waiting for a measurement that is not done.
        this.settleClock({ unavailable: "unanswered" });
        this.clockMeasurement.abort();
      }
      this.log.conductor({ kind: "run_phase", by: "conductor", phase });
    }
    // Progress at or after the attempt deadline enters cleanup without a timeout command.
    if (before !== "cleanup" && phase === "cleanup" && PROGRESS.has(event.type)) {
      this.reason ??= `Run exceeded ${state.timeoutMs}ms`;
      this.interrupt(new Interrupt("budget", this.reason));
    }
  }

  // Interrupted work keeps running until it settles; a resource it yields late joins cleanup.
  private guard<T>(work: Promise<T>, adopt?: (value: T) => void): Promise<T> {
    return race(this.track(work), this.signal, adopt);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.active.add(work);
    const forget = () => this.active.delete(work);
    work.then(forget, forget);
    return work;
  }

  // A late resource joins the attempt while the cleanup action that releases it is still ahead.
  // Once that action has started, it is released at once and the remaining actions wait for it.
  private adopt(action: CleanupAction, keep: () => void, release: () => Promise<unknown>): void {
    const ahead =
      this.state.phase === "cleanup"
        ? this.state.pendingCleanup.includes(action) && this.currentAction !== action
        : !this.cleanedUp;
    if (ahead) return keep();
    // After cleanup nothing is left to report to; the run already recorded that interrupted
    // work did not stop in time.
    if (this.cleanedUp) return void release().catch(() => {});
    const released: Promise<void> = release()
      .then(
        () => {},
        (error: unknown) => {
          this.lateFailures.push(`late ${action}: ${message(error)}`);
        }
      )
      .finally(() => this.lateReleases.delete(released));
    this.lateReleases.add(released);
  }

  private useStage(handle: StageHandle): void {
    const capabilities = [
      handle.conductorToken,
      ...Object.values(handle.actorTokens),
      handle.screenAccess?.token ?? "",
    ];
    this.redactor.add(capabilities);
    this.stageRedactor.add(capabilities);
    this.handle = handle;
  }

  private async stopActiveWork(): Promise<void> {
    if (this.active.size === 0) return;
    const timeoutMs = this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    if (!(await settlesWithin(Promise.allSettled([...this.active]), timeoutMs)))
      throw new Error(`Interrupted work did not stop within ${timeoutMs}ms`);
  }

  // Runs beside the attempt, which never waits for it: stage events that come first count from
  // their arrival. Not tracked either, so a stage that never answers costs only the measurement.
  private measureClock(stage: StageClient): void {
    if (this.stageClock) return;
    this.stageClock = "measuring";
    this.log.stageClock({ unavailable: "measuring" });
    const signal = AbortSignal.any([
      this.clockMeasurement.signal,
      AbortSignal.timeout(STAGE_CLOCK_TIMEOUT_MS),
    ]);
    void measureStageClock(stage, () => this.log.now(), signal).then((clock) =>
      this.settleClock(clock)
    );
  }

  // Logged at once, whatever phase the run is in, so someone watching it live sees it too.
  private settleClock(clock: StageClock): void {
    if (this.stageClock !== "measuring") return;
    this.stageClock = "settled";
    this.log.stageClock(clock);
  }

  private async provision(): Promise<void> {
    this.signal.throwIfAborted();
    this.stageStartedAt = this.deps.clock.now();
    const handle = await this.guard(
      this.deps.executor.provision(
        {
          runId: this.runId,
          placement: this.deps.placement,
          actors: this.lanes.map((lane) => lane.actor),
          views: Object.values(this.plan.views),
          ...(this.plan.providers && { providers: this.plan.providers }),
        },
        this.stageLifetime.signal
      ),
      (late) =>
        this.adopt(
          "dispose_stage",
          () => this.useStage(late),
          () => late.asyncDispose()
        )
    );
    this.useStage(handle);
    const stage = this.deps.connectStage(handle);
    const recorder = new StageRecorder(
      (event) => this.log.conductor(event),
      (event) => this.log.stage(event),
      // Hooks can record too.
      () => this.measureClock(stage)
    );
    this.stage = recorder.wrap(stage, "conductor");
    this.hookStage = recorder.wrap(stage, "hook");
    this.pump = new StageEventPump(stage, (event) => {
      if (event.by === "conductor") return recorder.echo(event);
      this.log.stage(event);
      if (event.kind === "action" && event.by === "agent" && event.actor) {
        const waiting = this.waitingTools.get(event.actor);
        if (waiting)
          waiting.delivered.set(event.tool, (waiting.delivered.get(event.tool) ?? 0) + 1);
      }
      if (this.deps.replayCache && event.kind === "action" && event.by === "agent" && event.step) {
        const events = this.cacheActions.get(event.step) ?? [];
        events.push(event);
        this.cacheActions.set(event.step, events);
      }
      this.followBlackboard(event);
      this.together.follow(event);
    });
    if (this.plan.record.includes("rrweb")) this.measureClock(stage);
  }

  // The stage holds the blackboard for vars_get; the conductor follows the same writes to
  // resolve {{vars.<actor>.<name>}} and release waits for signals.
  private followBlackboard(event: RunEvent): void {
    if (
      event.kind !== "action" ||
      (event.by !== "agent" && event.by !== "program") ||
      !event.ok ||
      !event.actor
    )
      return;
    const { name, value } = event.args;
    if (typeof name !== "string") return;
    if (event.tool === "vars_set" && typeof value === "string") {
      const vars = this.board.get(event.actor) ?? new Map<string, string>();
      vars.set(name, value);
      this.board.set(event.actor, vars);
      this.boardWrites.set(`${event.actor}.${name}`, this.writes(event.actor, name) + 1);
    } else if (event.tool === "signal_send") this.scheduler.signalSent(`${event.actor}.${name}`);
  }

  private writes(actor: string, name: string): number {
    return this.boardWrites.get(`${actor}.${name}`) ?? 0;
  }

  private async acquireLeases(): Promise<void> {
    const declarations = [
      ...this.plan.lanes.map((lane) => ({ actor: lane.actor, lease: lane.spec.lease })),
      { actor: "$flow", lease: this.plan.lease },
    ].filter((item) => item.lease !== undefined);
    if (!declarations.length) return;
    const resources: string[] = [];
    const requests: { actor: string; kind: string }[] = [];
    for (const declaration of declarations) {
      const kinds = declaration.lease!.split("+");
      if (kinds.length > 1 || (RESOURCE_KINDS as readonly string[]).includes(kinds[0]!)) {
        if (kinds.some((kind) => !(RESOURCE_KINDS as readonly string[]).includes(kind)))
          throw new Error("Invalid typed lease expression; expected resource kinds joined with +");
        requests.push(...kinds.map((kind) => ({ actor: declaration.actor, kind })));
      } else resources.push(declaration.lease!);
    }
    const wanted = new Map<string, { actor: string; kind: string; count: number }>();
    for (const request of requests) {
      const key = JSON.stringify([request.actor, request.kind]);
      const entry = wanted.get(key) ?? { ...request, count: 0 };
      entry.count++;
      wanted.set(key, entry);
    }
    // The first step each actor cannot start until the lease is granted.
    const blocked = (actor: string) => {
      const step = this.lanes.find((lane) => lane.actor === actor)?.steps[0]?.id;
      return step === undefined ? {} : { step };
    };
    this.log.conductor({
      kind: "lease_requested",
      by: "conductor",
      resources: [
        ...[...new Set(resources)].flatMap((resource) =>
          this.namedOwners(this.lanes[0]!.actor, resource).map((actor) => ({
            actor,
            kind: "named",
            count: 1,
            resource,
            ...blocked(actor),
          }))
        ),
        ...[...wanted.values()].map((entry) => ({ ...entry, ...blocked(entry.actor) })),
      ],
    });
    const { leases } = this.deps;
    const lease = await this.guard(
      leases.acquire(
        {
          runId: this.runId,
          actor: this.lanes[0]!.actor,
          resources,
          ...(requests.length ? { requests } : {}),
        },
        this.signal
      ),
      (late) =>
        this.adopt(
          "release_leases",
          () => this.leases.push(late),
          () => this.releaseLease(late)
        )
    ).catch((error: unknown) => {
      this.log.conductor({
        kind: "lease_failed",
        by: "conductor",
        reason: leaseFailure(this.signal.aborted ? this.signal.reason : error),
      });
      throw error;
    });
    this.leases.push(lease);
    this.redactor.add(
      (lease.allocations ?? []).flatMap((allocation) => credentialSecrets(allocation.value))
    );
    this.redactor.add(Object.values(lease.resources).flatMap((value) => credentialSecrets(value)));
    this.log.conductor({
      kind: "lease_acquired",
      by: "conductor",
      leaseId: lease.id,
      ...(lease.expiresAt !== undefined && { expiresAt: lease.expiresAt }),
      resources: [
        ...Object.keys(lease.resources).flatMap((resource) =>
          this.namedOwners(lease.actor, resource).map((actor) => ({
            actor,
            kind: "named",
            resource,
          }))
        ),
        ...(lease.allocations ?? []).map(({ actor, kind, resource }) => ({
          actor,
          kind,
          resource,
        })),
      ],
    });
    if (lease.expiresAt !== undefined)
      this.leaseTimer = setTimeout(
        () => {
          this.infrastructureFailure = "lease-expired";
          const error = new Interrupt("timeout", "lease-expired: QA resource lease expired");
          this.leaseDeadline.abort(error);
          this.interrupt(error);
        },
        Math.max(0, lease.expiresAt - this.deps.clock.now())
      );
  }

  private async setup(): Promise<void> {
    this.setupStarted = true;
    const storageStates: Record<string, JsonObject> = {};
    const ownedViews = this.lanes.flatMap((lane) =>
      lane.views
        .filter(
          (view) =>
            PAGE_SURFACES.has(this.plan.views[view].surface) ||
            ["discord", "telegram", "email"].includes(this.plan.views[view].surface) ||
            this.plan.providers?.some(
              (capability) =>
                capability.kind === "surface" &&
                capability.id === this.plan.views[view].surface &&
                capability.provider !== "open-qa"
            )
        )
        .map((view) => ({ actor: lane.actor, view, id: this.viewId(lane.actor, view) }))
    );
    for (const call of this.plan.hooks.setup) {
      const result = await this.guard(
        this.deps.hooks.run(this.resolveVariables(call), this.hookContext("setup"), this.signal)
      );
      this.mergeHookVars(result);
      // Keys are stage view IDs: `<actor>.<view>` for a view several actors declare.
      for (const [view, state] of Object.entries(result?.storageStates ?? {})) {
        if (
          !ownedViews.some(
            (page) => page.id === view && PAGE_SURFACES.has(this.plan.views[page.view].surface)
          )
        )
          throw new Error(`Hook returned storageState for unsupported view: ${view}`);
        if (unsupportedWebStorage(state))
          throw new Error(
            "Browser storage state import is blocked for IndexedDB and sessionStorage"
          );
        storageStates[view] = structuredClone(state);
        this.redactor.add(storageSecrets(state));
        this.stageRedactor.add(storageSecrets(state));
      }
    }
    const stage = this.stage!;
    const open = async (request: Parameters<StageClient["openView"]>[0], signal: AbortSignal) => {
      const view = await stage.openView(request, signal);
      if (view.browserSettings) this.browserDevices.set(view.view, view.browserSettings);
      this.deps.onViewOpened?.(this.runId, view);
      return view;
    };
    const opened: string[] = [];
    await stage.addRedactions?.({ values: [...this.stageRedactor.values()] }, this.signal);
    for (const { actor, view, id } of ownedViews) {
      const spec = this.resolveVariables(this.plan.views[view], actor);
      const custom = this.plan.providers?.find(
        (capability) =>
          capability.kind === "surface" &&
          capability.id === spec.surface &&
          capability.provider !== "open-qa"
      );
      if (custom) {
        await this.guard(
          open(
            {
              actor,
              view: id,
              type: "provider",
              surface: custom.id,
              url: new URL(spec.start ?? "/", this.deps.target.url).href,
            },
            this.signal
          )
        );
        continue;
      }
      if (spec.surface === "telegram") {
        const telegram = telegramLease(
          this.leases.map((lease) => ({
            ...lease,
            actor,
            resources: this.namedResources(lease, actor),
          })),
          actor,
          spec.chat
        );
        this.redactor.add([telegram.token]);
        this.stageRedactor.add([telegram.token]);
        await stage.addRedactions?.({ values: [...this.stageRedactor.values()] }, this.signal);
        await this.guard(
          open(
            {
              actor,
              view: id,
              ...(spec.isolation && { isolation: spec.isolation }),
              type: "rendered",
              template: "telegram",
              telegram,
            },
            this.signal
          )
        );
        opened.push(id);
        continue;
      }
      await this.guard(
        open(
          spec.surface === "email"
            ? {
                actor,
                view: id,
                ...(spec.isolation && { isolation: spec.isolation }),
                type: "rendered",
                template: "email",
                email: { address: emailLease(this.leases, actor, this.marker) },
              }
            : spec.surface === "discord"
              ? {
                  actor,
                  view: id,
                  ...(spec.isolation && { isolation: spec.isolation }),
                  type: "rendered",
                  template: "chat",
                  source: { surface: "discord", channel: spec.chat! },
                }
              : {
                  actor,
                  view: id,
                  ...(spec.isolation && { isolation: spec.isolation }),
                  type: "page",
                  url: new URL(spec.start ?? "/", this.deps.target.url).href,
                  ...(spec.device && { device: spec.device }),
                  ...(spec.popup && { popup: spec.popup }),
                  ...(storageStates[id] !== undefined && { storageState: storageStates[id] }),
                },
          this.signal
        )
      );
      opened.push(id);
    }
    if (this.plan.record.includes("rrweb") && opened.length > 0) {
      // The request may take effect even if cancellation prevents its reply.
      this.recording = true;
      await this.guard(stage.recordStart({ views: opened }, this.signal));
    }
  }

  // Each lane runs its steps in order and waits in the scheduler for other lanes' steps and
  // signals. The first step that does not pass stops every lane; the verdict comes from the
  // steps that finished, so a step that was stopped midway counts for nothing.
  private async runSteps(): Promise<void> {
    const halt = new AbortController();
    try {
      if (this.plan.run) {
        try {
          await this.guard(
            executeProgram(this.plan.run, {
              signal: this.signal,
              lanes: this.lanes,
              views: this.plan.views,
              step: (actor, spec, operation) => this.programStep(actor, spec, operation),
              tools: (calls, signal) => this.programTools(calls, signal),
            })
          );
        } catch (error) {
          if (!(error instanceof ProgramStepError)) throw error;
        }
        return;
      }
      const results = await Promise.allSettled(this.lanes.map((lane) => this.runLane(lane, halt)));
      const failure = results.find((result) => result.status === "rejected");
      if (!failure) return;
      const error: unknown = failure.reason;
      if (error instanceof DeadlockError)
        this.log.conductor({
          kind: "deadlock",
          by: "conductor",
          lanes: error.lanes.map((lane) => ({ ...lane, waitsFor: [...lane.waitsFor] })),
        });
      throw error;
    } finally {
      const sessions = [...this.sessions];
      this.sessions.clear();
      const closed = await Promise.allSettled(sessions.map(([, { session }]) => session.close()));
      closed.forEach((result, index) => {
        if (result.status === "rejected")
          this.closeFailures.push(
            `Agent session for ${sessions[index]![0]} did not close: ${message(result.reason)}`
          );
      });
    }
  }

  private programStepIndex = 0;
  private readonly programStepTemplates = new Map<string, CompiledStep>();
  private programActors?: Record<string, ExecutionLane["spec"]>;
  private async programStep<T>(
    actor: string,
    spec: ProgramStep,
    operation?: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const lane = this.lanes.find((lane) => lane.actor === actor)!;
    const id = `step-${++this.programStepIndex}`;
    const cacheKey = JSON.stringify([actor, spec]);
    let template = this.programStepTemplates.get(cacheKey);
    if (!template) {
      this.programActors ??= Object.fromEntries(
        this.plan.lanes.map((lane) => [lane.actor, lane.spec])
      );
      // IDs are excluded from step hashes; reuse validation and normalization for
      // repeated dynamic steps without recompiling every actor and view each time.
      const compiled = compile(
        parseFlow({
          key: this.plan.key,
          name: this.plan.name,
          story: this.plan.story,
          prod: this.plan.prod,
          actors: this.programActors,
          views: this.plan.views,
          steps: [{ id: "program-step", actor, ...spec }],
        })
      );
      template = compiled.lanes.find((lane) => lane.actor === actor)!.steps[0]!;
      this.programStepTemplates.set(cacheKey, template);
    }
    const original = { ...template, id };
    const step = {
      ...this.resolveVariables(original, actor, this.blackboardVars()),
      level: this.deps.level ?? original.level,
    };
    let value!: T;
    let toolFailure: ProgramToolError | undefined;
    const state = await this.runStep(
      lane,
      step,
      this.signal,
      operation
        ? async (signal) => {
            try {
              value = await operation(signal);
            } catch (error) {
              if (error instanceof ProgramToolError) toolFailure = error;
              throw error;
            }
          }
        : undefined
    );
    this.steps.push(state);
    this.executed.push(original);
    if (state.phase !== "passed" && toolFailure) throw toolFailure;
    if (state.phase !== "passed") throw new ProgramStepError(`Program step ${id} failed`);
    return value;
  }

  private async programTools(calls: TogetherCall[], signal: AbortSignal) {
    if (!this.stage!.executeTools) throw new Error("Stage does not support program tools");
    const limit = this.plan.budget?.actions;
    if (limit !== undefined && this.actions + calls.length > limit) {
      this.interrupt(new Interrupt("budget", `Run exceeded its budget of ${limit} actions`));
      this.signal.throwIfAborted();
    }
    const resolved = calls.map(({ actor, tool, args }) => {
      this.actions++;
      this.laneActions.set(actor, (this.laneActions.get(actor) ?? 0) + 1);
      const lane = this.lanes.find((lane) => lane.actor === actor)!;
      const values = this.resolveVariables(args, actor, this.blackboardVars());
      if (values.view === undefined && PROGRAM_VIEW_TOOLS.includes(tool) && lane.views.length === 1)
        values.view = lane.views[0]!;
      for (const key of ["view", "page", "sourceView"])
        if (typeof values[key] === "string") values[key] = this.viewId(actor, values[key]);
      return { actor, tool, args: values };
    });
    const { results } = await race(
      this.track(this.stage!.executeTools({ calls: resolved }, signal)),
      signal
    );
    this.pump!.nudge();
    if (results.length !== calls.length) throw new Error("Stage returned an incomplete tool batch");
    for (const { actor } of calls) {
      const delivered = await this.pump!.awaitActorActions(
        actor,
        this.laneActions.get(actor)!,
        this.deps.actionEventsTimeoutMs ?? DEFAULT_ACTION_EVENTS_TIMEOUT_MS,
        signal
      );
      signal.throwIfAborted();
      if (!delivered) throw new Error("Stage did not deliver program tool actions");
    }
    return results;
  }

  private async runLane(lane: ExecutionLane, halt: AbortController): Promise<void> {
    const signal = AbortSignal.any([this.signal, halt.signal]);
    try {
      for (const original of lane.steps) {
        await this.scheduler.wait(lane.actor, original, signal);
        const step = {
          ...this.resolveVariables(original, lane.actor, this.blackboardVars()),
          level: this.deps.level ?? original.level,
        };
        const state = await this.runStep(lane, step, signal);
        // Another lane ended the run while this step was finishing.
        if (halt.signal.aborted) return;
        this.steps.push(state);
        this.executed.push(original);
        if (state.phase !== "passed") return halt.abort(new Error("Another lane stopped"));
        this.queueCacheStep(lane, original);
        this.scheduler.stepPassed(step.id);
        if (step.barrier && this.together.passed(step)) this.scheduler.stepPassed(step.barrier);
      }
      this.scheduler.laneFinished(lane.actor);
    } catch (error) {
      if (halt.signal.aborted && error === halt.signal.reason) return;
      halt.abort(new Error("Another lane stopped"));
      throw error;
    }
  }

  private queueCacheStep(lane: ExecutionLane, step: CompiledStep): void {
    if (this.deps.reviewer && !this.reviewFinished) return;
    if (step.judge !== undefined && this.judgeResults.get(step.id)?.verdict !== "passed") return;
    if (
      !this.deps.replayCache ||
      this.replayed.has(step.id) ||
      this.pendingReviews.has(step.id) ||
      (this.replayFailures.has(step.id) && !this.heals.has(step.id))
    )
      return;
    const write: CacheWrite = { actor: lane.actor, step: step.id, status: "pending" };
    const work = this.cacheStep(lane, step).then(
      () => {
        write.status = "saved";
      },
      () => {
        write.status = "failed";
      }
    );
    this.cacheWrites.set(work, write);
  }

  private async finishCacheWrites(external?: AbortSignal): Promise<void> {
    if (!this.cacheWrites.size && !this.heals.size) return;
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(),
      this.deps.cacheWriteTimeoutMs ?? DEFAULT_CACHE_WRITE_TIMEOUT_MS
    );
    const signal = AbortSignal.any([this.signal, deadline.signal, ...(external ? [external] : [])]);
    try {
      await race(Promise.all(this.cacheWrites.keys()), signal);
    } catch {
      // Only the wait is canceled: adapters may finish later. Their promises always
      // have rejection handlers and must never emit events after run_finished.
    } finally {
      clearTimeout(timer);
    }
    for (const write of this.cacheWrites.values()) {
      if (write.status === "saved") continue;
      // Storage errors may contain credentials or connection strings.
      this.log.conductor({
        kind: "cache_warning",
        by: "conductor",
        actor: write.actor,
        step: write.step,
        message:
          "Replay cache write failed or did not finish in time; continuing without waiting for the cache",
      });
    }
    this.cacheWrites.clear();
    for (const [step, heal] of this.heals) {
      this.log.conductor({
        kind: "heal_result",
        runtime: (this.deps.healRuntime ?? this.deps.runtime).id,
        ...(this.deps.healModel && { model: this.deps.healModel }),
        ...(this.deps.healModelAccess && { modelAccess: this.deps.healModelAccess }),
        by: "conductor",
        actor: heal.actor,
        step,
        sourceVersion: heal.sourceVersion,
        mode: heal.mode,
        outcome: heal.passed ? "passed" : "failed",
        cache: heal.entry
          ? heal.entry.approval === "pending"
            ? "pending"
            : "saved"
          : "unavailable",
        ...(heal.entry && {
          cacheId: `${replayCacheKey(heal.entry.key)}:${heal.entry.version}`,
          version: heal.entry.version,
        }),
        ...(heal.beforeShot && {
          beforeShot: heal.beforeShot.shot,
          ...(heal.beforeShot.shotMasked !== undefined && {
            beforeShotMasked: heal.beforeShot.shotMasked,
          }),
        }),
        ...(heal.shot && heal.shot),
      });
    }
    this.heals.clear();
  }

  private async cacheStep(lane: ExecutionLane, step: CompiledStep): Promise<void> {
    const actions = this.cacheActions.get(step.id) ?? [];
    const calls = this.cacheCalls.get(step.id) ?? [];
    this.cacheActions.delete(step.id);
    this.cacheCalls.delete(step.id);
    if (!this.deps.replayCache || !step.expect.length || step.expect.some(isVisualCheck)) return;
    if (actions.length !== calls.length) return;
    const paired: RunEvent[] = [];
    for (let i = 0; i < actions.length; i++) {
      const event = actions[i];
      if (
        event.kind !== "action" ||
        event.actor !== lane.actor ||
        event.tool !== calls[i].tool ||
        this.cacheArgs(event.args) !== this.cacheArgs(calls[i].args)
      )
        return;
      paired.push({ ...event, args: calls[i].args });
    }
    const suffix = normalizeActions(paired, this.redactor);
    const heal = this.heals.get(step.id);
    // Unknown effects cannot be encoded as a reusable replacement. Never guess.
    if (
      heal &&
      (!heal.prefix ||
        !suffix?.length ||
        (heal.mode === "review" && !this.deps.replayCache.pending))
    )
      return;
    const composed = suffix && composeHealedCommands(heal?.prefix ?? [], suffix);
    if (heal && composed?.overlap) heal.mode = "review";
    if (heal?.mode === "review" && !this.deps.replayCache.pending) return;
    const commands = composed?.commands;
    const draft = {
      schemaVersion: 1 as const,
      key: {
        flowKey: this.plan.key,
        stepHash: step.stepHash,
        targetOriginHash: replayTargetOriginHash(this.deps.target.url),
        actor: lane.actor,
        ...(lane.spec.persona && { persona: lane.spec.persona }),
      },
      runId: this.runId,
      step: step.id,
      createdAt: this.deps.clock.now(),
      commands,
      postconditions: step.expect,
      ...(heal && {
        healing: { sourceVersion: heal.sourceVersion, mode: heal.mode },
        healedBy: this.deps.principalId ?? "local",
        ...(heal.mode === "review" && { approval: "pending" as const }),
      }),
    };
    if (
      !commands ||
      cacheContainsPrivateData(draft, this.redactor) ||
      (step.barrier &&
        (!commands.at(-1)?.arm || commands.filter((command) => command.arm).length !== 1))
    )
      return;
    const entry = await this.deps.replayCache.append({ ...draft, commands });
    if (heal) heal.entry = entry;
  }

  private async tryReplay(
    lane: ExecutionLane,
    step: CompiledStep,
    signal: AbortSignal
  ): Promise<boolean> {
    // Visual checks need a baseline from the current checkout and one capture per attempt.
    if (!this.deps.replayCache || !step.expect.length || step.expect.some(isVisualCheck))
      return false;
    let attempted = false;
    let source: ReplayCacheEntry | undefined;
    const warn = (reason: string) => {
      const safe = this.redactor.text(reason).slice(0, 2000);
      this.replayFailures.set(step.id, { reason: safe, attempted });
      this.log.conductor({
        kind: "cache_warning",
        by: "conductor",
        actor: lane.actor,
        step: step.id,
        message: safe,
      });
    };
    try {
      const key = {
        flowKey: this.plan.key,
        stepHash: step.stepHash,
        targetOriginHash: replayTargetOriginHash(this.deps.target.url),
        actor: lane.actor,
        ...(lane.spec.persona && { persona: lane.spec.persona }),
      };
      // A pending replacement suspends the old replay too, until explicit approval.
      if (
        (await race(this.deps.replayCache.pending?.(key) ?? Promise.resolve([]), signal)).length
      ) {
        this.pendingReviews.add(step.id);
        warn(
          "Replay cache was not used: a healed version is pending review; continuing with the agent"
        );
        return false;
      }
      if (this.deps.replay === "off" || !this.stage?.replay) return false;
      const raw = await race(this.deps.replayCache.latest(key), signal);
      if (!raw) return false;
      // Adapters validate storage too; never trust it as the execution boundary.
      const parsed = replayCacheEntrySchema.safeParse(raw);
      if (
        !parsed.success ||
        parsed.data.approval === "pending" ||
        parsed.data.approval === "rejected" ||
        cacheContainsPrivateData(raw, this.redactor) ||
        replayCacheKey(parsed.data.key) !== replayCacheKey(key) ||
        hasReplaySecretReference({ ...parsed.data, commands: [] }) ||
        parsed.data.commands.some((command) => !replaySecretsAllowed(command))
      ) {
        warn("Replay cache was not used: safety validation failed; continuing with the agent");
        return false;
      }
      source = parsed.data;
      const sourceCommands = source.commands;
      const entry = this.resolveVariables(parsed.data, lane.actor, this.blackboardVars());
      if (
        cacheContainsPrivateData(entry, this.redactor) ||
        entry.commands.some((command) => !replaySecretsAllowed(command)) ||
        JSON.stringify(entry.postconditions) !== JSON.stringify(step.expect) ||
        Boolean(step.barrier) !== Boolean(entry.commands.at(-1)?.arm)
      ) {
        warn(
          "Replay cache was not used: it no longer matches this step; continuing with the agent"
        );
        return false;
      }
      const commands: ReplayRequest["commands"] = await race(
        Promise.all(
          entry.commands.map(async (command) => {
            const crop = command.target?.crop;
            const cropImage = crop ? await this.deps.replayImage?.(entry.runId, crop) : undefined;
            const end = command.target?.layer === "pixel" ? command.target.end : undefined;
            const endCropImage = end
              ? await this.deps.replayImage?.(entry.runId, end.crop)
              : undefined;
            return {
              ...command,
              ...(cropImage && { cropImage }),
              ...(endCropImage && { endCropImage }),
            };
          })
        ),
        signal
      );
      attempted = true;
      this.log.conductor({
        kind: "step_phase",
        by: "conductor",
        actor: lane.actor,
        step: step.id,
        phase: "replaying",
      });
      const result = await race(
        this.track(
          this.stage.replay(
            {
              actor: lane.actor,
              step: step.id,
              commands,
              postconditions: step.expect.map((condition) => ({
                ...this.stageCondition(lane.actor, condition),
                ...(lane.views[0] && typeof condition.view !== "string"
                  ? { view: this.viewId(lane.actor, lane.views[0]) }
                  : {}),
              })),
            },
            signal
          )
        ),
        signal
      );
      if (result.ok) {
        this.replayed.add(step.id);
        this.log.conductor({
          kind: "step_phase",
          by: "conductor",
          actor: lane.actor,
          step: step.id,
          phase: step.barrier ? "replaying" : "checking",
        });
        return true;
      }
      const completed = Math.min(commands.length, result.commandIndex);
      const mode = this.healMode();
      if (mode !== "off") {
        const targets = result.completed;
        const prefix =
          result.retrySafe &&
          targets?.length === completed &&
          targets.every((command, i) => !sourceCommands[i].target || command.target)
            ? sourceCommands.slice(0, completed).map((command, index) => ({
                ...command,
                ...(targets[index].target && { target: targets[index].target }),
              }))
            : undefined;
        this.heals.set(step.id, {
          actor: lane.actor,
          sourceVersion: source.version,
          mode: result.commandIndex === commands.length ? "review" : mode,
          prefix,
        });
      }
      warn(
        `Replay stopped at command index ${result.commandIndex} (zero-based); ${completed} of ${commands.length} commands completed successfully${completed ? ` (indices 0 through ${completed - 1})` : ""}. Failure: ${result.reason}`
      );
    } catch {
      signal.throwIfAborted();
      const mode = this.healMode();
      if (attempted && source && mode !== "off")
        this.heals.set(step.id, {
          actor: lane.actor,
          sourceVersion: source.version,
          mode,
        });
      warn(
        attempted
          ? "Replay execution failed; completed command count is unknown; continuing with the agent from the current state"
          : "Replay cache was not used: it could not be read or prepared; continuing with the agent"
      );
    } finally {
      if (attempted && !this.replayed.has(step.id))
        this.log.conductor({
          kind: "step_phase",
          by: "conductor",
          actor: lane.actor,
          step: step.id,
          phase: this.heals.has(step.id) ? "healing" : "agent",
        });
    }
    return false;
  }

  private healMode(): "auto" | "review" | "off" {
    return this.plan.heal ?? (this.plan.tier === "T1" ? "review" : "auto");
  }

  private async healShot(lane: ExecutionLane, signal: AbortSignal) {
    if (!this.stage?.executeTools || !lane.views[0]) return;
    try {
      const result = await race(
        this.track(
          this.stage.executeTools(
            {
              calls: [
                {
                  actor: lane.actor,
                  tool: "view_screenshot",
                  args: { view: this.viewId(lane.actor, lane.views[0]) },
                },
              ],
            },
            signal
          )
        ),
        signal
      );
      this.laneActions.set(lane.actor, (this.laneActions.get(lane.actor) ?? 0) + 1);
      this.pump?.nudge();
      const shot = result.results[0];
      return shot?.shot
        ? { shot: shot.shot, ...(shot.shotMasked !== undefined && { shotMasked: shot.shotMasked }) }
        : undefined;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  }

  // The stage masks secret references as well as values. Compare the rest of each
  // call before pairing its original variables with the stage's trusted target.
  private cacheArgs(value: unknown): string {
    const masked = (value: unknown): unknown => {
      if (typeof value === "string")
        return this.redactor
          .text(value.replace(/{{\s*secrets\.[\w.-]+\s*}}/g, "***"))
          .replaceAll("[redacted]", "***");
      if (Array.isArray(value)) return value.map(masked);
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => [key, masked(item)])
        );
      return value;
    };
    return JSON.stringify(masked(value));
  }

  // Hook vars, plus each actor's blackboard vars under its name: {{vars.alice.bind_code}}.
  private blackboardVars(): JsonObject {
    const vars: JsonObject = { ...this.vars };
    for (const [actor, values] of this.board) {
      if (Object.hasOwn(vars, actor))
        throw new Error(`Hook variable ${actor} has the same name as an actor`);
      vars[actor] = Object.fromEntries(values);
    }
    return vars;
  }

  // The step's signal bounds the start: a runtime may only check its signal before it launches.
  private async startAgent(
    lane: ExecutionLane,
    signal: AbortSignal,
    healing = false
  ): Promise<AgentSession> {
    const { actor } = lane;
    const handle = this.handle!;
    const token = handle.actorTokens[actor];
    if (token === undefined) throw new Error(`Stage has no token for actor ${actor}`);
    const system = buildAgentSystem({
      plan: this.plan,
      lane,
      qaMd: this.deps.brief.qaMd,
      personas: this.deps.brief.personas,
    });
    const limit =
      this.plan.budget?.enforcement !== "hard" && this.deps.billing === "metered"
        ? this.plan.budget?.usd
        : undefined;
    const maxBudgetUsd = limit === undefined ? undefined : limit - (this.usage.costUsd ?? 0);
    if (maxBudgetUsd !== undefined && maxBudgetUsd <= 0) {
      this.interrupt(new Interrupt("budget", `Run exceeded its budget of $${limit}`));
      this.signal.throwIfAborted();
    }
    return race(
      this.track(
        (healing ? (this.deps.healRuntime ?? this.deps.runtime) : this.deps.runtime).start(
          {
            ...(healing && this.deps.healModel && { model: this.deps.healModel }),
            ...(maxBudgetUsd !== undefined && { maxBudgetUsd }),
            actor,
            mcp: { url: `${handle.endpoint.replace(/\/+$/, "")}/mcp`, token },
            system,
          },
          signal
        )
      ),
      signal,
      (late) =>
        this.adopt(
          "dispose_stage",
          () => this.strays.add(late),
          () => late.close()
        )
    );
  }

  private async session(
    lane: ExecutionLane,
    level: CompiledStep["level"],
    signal: AbortSignal,
    healing = false
  ): Promise<AgentSession> {
    const current = this.sessions.get(lane.actor);
    if (current?.level === level && current.healing === healing) return current.session;
    this.sessions.delete(lane.actor);
    if (current) await this.closeForLevel(lane.actor, current.session, signal);
    const session = await this.startAgent(lane, signal, healing);
    this.sessions.set(lane.actor, { session, level, healing });
    return session;
  }

  private async closeForLevel(
    actor: string,
    session: AgentSession,
    signal: AbortSignal
  ): Promise<void> {
    const closing = session.close();
    try {
      await race(closing, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      this.closing.set(
        closing.catch((cause: unknown) => {
          this.closeFailures.push(`Agent session for ${actor} did not close: ${message(cause)}`);
        }),
        actor
      );
      throw error;
    }
  }

  private async runStep(
    lane: ExecutionLane,
    step: CompiledStep,
    laneSignal: AbortSignal,
    operation?: (signal: AbortSignal) => Promise<void>
  ): Promise<StepState> {
    const { actor } = lane;
    this.log.conductor({ kind: "step_started", by: "conductor", actor, step: step.id });
    const stepTimeoutMs =
      step.within === undefined
        ? (this.deps.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)
        : parseDuration(step.within);
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          step.barrier
            ? new TogetherTimeoutError(this.togetherTimeout(step, stepTimeoutMs))
            : undefined
        ),
      stepTimeoutMs
    );
    const signal = AbortSignal.any([laneSignal, deadline.signal]);
    let state = transitionStep(createStepState(), { type: "start" });
    let beforeScreenshots: NonNullable<EvidenceBundle["screenshots"]> = [];
    try {
      await race(
        this.track(
          this.stage!.setStep(
            {
              actor,
              step: step.id,
              level: step.level,
              ...(this.deps.recordPlaywright && { recordPlaywright: true }),
              ...(step.barrier && { barrier: step.barrier }),
            },
            signal
          )
        ),
        signal
      );
      if (
        this.deps.reviewer &&
        this.deps.reviewerScreenshots !== false &&
        lane.views.length &&
        this.plan.tier !== "T1"
      ) {
        try {
          const captureSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
          const response = await race(
            this.track(
              this.stage!.captureEvidence!(
                {
                  actor,
                  step: step.id,
                  screenshots: true,
                  phase: "before",
                },
                captureSignal
              )
            ),
            captureSignal
          );
          beforeScreenshots =
            response.screenshots ??
            response.views.map((v) => ({
              view: v.view,
              ...(v.shot && { shot: v.shot }),
              phase: "before",
              omitted: "stage did not return images",
            }));
        } catch {
          beforeScreenshots = lane.views.map((view) => ({
            view: this.viewId(actor, view),
            phase: "before",
            omitted: "evidence capture unavailable",
          }));
        }
      }
      if (this.deps.reviewer && this.deps.reviewerScreenshots !== false && this.plan.tier === "T1")
        beforeScreenshots = lane.views.map((view) => ({
          view: this.viewId(actor, view),
          phase: "before",
          omitted: "T1 skips pre-step screenshots",
        }));
      if (operation) await race(this.track(operation(signal)), signal);
      if (typeof step.waitFor === "object") {
        const failure = await this.waitForCondition(
          lane,
          step,
          signal,
          laneSignal,
          deadline.signal
        );
        if (failure) state = transitionStep(state, { type: "fail", ...failure });
      }
      let replayed = false;
      if (!operation && state.phase === "agent") {
        state = transitionStep(state, { type: "replay" });
        replayed = await this.tryReplay(lane, step, signal);
        state = transitionStep(state, {
          type: replayed ? (step.barrier ? "replay_armed" : "replay_done") : "replay_fallback",
        });
      }
      const failure = this.replayFailures.get(step.id);
      if (!replayed && failure?.attempted && this.healMode() === "off")
        state = transitionStep(state, {
          type: "fail",
          reason: "error",
          message: "Replay failed and healing is off",
        });
      const heal = this.heals.get(step.id);
      if (heal && state.phase === "agent") {
        state = transitionStep(state, { type: "heal" });
        heal.beforeShot = await this.healShot(lane, signal);
      }
      if (
        !replayed &&
        step.do !== undefined &&
        (state.phase === "agent" || state.phase === "healing")
      )
        state = await this.act(
          lane,
          step,
          state,
          signal,
          laneSignal,
          deadline.signal,
          stepTimeoutMs
        );
      if (step.barrier && (state.phase === "agent" || state.phase === "healing")) {
        try {
          const fired = await race(this.together.wait(step, signal), signal);
          if (fired.actions.some((action) => !action.ok))
            state = transitionStep(state, {
              type: "fail",
              reason: "error",
              message: `Together ${step.barrier} action failed`,
            });
        } catch (error) {
          laneSignal.throwIfAborted();
          if (!deadline.signal.aborted && !(error instanceof TogetherTimeoutError)) throw error;
          state = transitionStep(state, {
            type: "fail",
            reason: "timeout",
            message:
              error instanceof TogetherTimeoutError
                ? error.message
                : this.togetherTimeout(step, stepTimeoutMs),
          });
        }
      }
      if (state.phase === "agent" || state.phase === "healing")
        state = transitionStep(state, { type: "step_done" });
      if (state.phase === "checking") {
        state = await this.check(
          lane,
          step,
          state,
          signal,
          laneSignal,
          deadline.signal,
          stepTimeoutMs
        );
      }
      if (heal) {
        heal.passed = state.phase === "passed";
        heal.shot = await this.healShot(lane, signal);
      }
    } catch (error) {
      laneSignal.throwIfAborted();
      if (!operation && !deadline.signal.aborted) throw error;
      state = transitionStep(state, {
        type: "fail",
        reason: deadline.signal.aborted ? "timeout" : "error",
        message: deadline.signal.aborted
          ? this.togetherTimeout(step, stepTimeoutMs)
          : message(error),
      });
    } finally {
      clearTimeout(timer);
    }
    if (this.deps.reviewer || (step.judge !== undefined && state.phase === "passed"))
      await this.captureStepInput(lane, step, laneSignal, beforeScreenshots);
    if (state.phase === "failed") {
      const reason = state.message ? `${state.reason}: ${state.message}` : state.reason;
      if (this.reason === undefined) this.blockedStep = state.reason === "blocked";
      this.reason ??= `Step ${step.id} failed with ${reason}`;
      this.log.conductor({
        kind: "step_finished",
        by: "conductor",
        actor,
        step: step.id,
        status: "failed",
        reason,
      });
    } else {
      this.log.conductor({
        kind: "step_finished",
        by: "conductor",
        actor,
        step: step.id,
        status: "passed",
      });
    }
    return state;
  }

  private togetherTimeout(step: CompiledStep, timeoutMs: number): string {
    if (!step.barrier) return `Step exceeded ${timeoutMs}ms`;
    if (this.together.isFiring(step.barrier))
      return (
        `Together ${step.barrier} exceeded ${timeoutMs}ms during fire (step ${step.id}); ` +
        "actions may already have executed"
      );
    const missing = this.together.missing(step.barrier);
    return missing.length
      ? `Together ${step.barrier} exceeded ${timeoutMs}ms; missing armed actors: ${missing.join(", ")}`
      : `Together ${step.barrier} exceeded ${timeoutMs}ms`;
  }

  // The step's agent turn, from starting its session through the delivery of its actions.
  private async act(
    lane: ExecutionLane,
    step: CompiledStep,
    state: StepState,
    signal: AbortSignal,
    laneSignal: AbortSignal,
    deadline: AbortSignal,
    stepTimeoutMs: number
  ): Promise<StepState> {
    const { actor } = lane;
    const saved = new Map(Object.keys(step.save).map((name) => [name, this.writes(actor, name)]));
    let session: AgentSession;
    try {
      session = await this.session(lane, step.level, signal, state.phase === "healing");
    } catch (error) {
      laneSignal.throwIfAborted();
      if (!deadline.aborted) throw error;
      return transitionStep(state, {
        type: "fail",
        reason: "timeout",
        message: this.togetherTimeout(step, stepTimeoutMs),
      });
    }
    const waiting = {
      calls: [] as { id: string; tool: string }[],
      delivered: new Map<string, number>(),
    };
    this.waitingTools.set(actor, waiting);
    let end: TurnEnd;
    try {
      end = await this.turn(lane, session, step, signal, state.phase === "healing");
    } catch (error) {
      end = { kind: "turn_end", reason: "error", message: message(error) };
    }
    // The turn's actions reach the log through the stage's stream, which may lag behind it.
    const actionsTimeoutMs = this.deps.actionEventsTimeoutMs ?? DEFAULT_ACTION_EVENTS_TIMEOUT_MS;
    // An interrupted tool call may never produce its action, so an abort ends the wait.
    const delivered = await this.pump!.awaitActorActions(
      actor,
      this.laneActions.get(actor) ?? 0,
      actionsTimeoutMs,
      signal
    );
    this.waitingTools.delete(actor);
    laneSignal.throwIfAborted();
    // Only this step's writes count: an earlier step may have saved the same name.
    const unsaved = [...saved].filter(([name, count]) => this.writes(actor, name) === count);
    if (deadline.aborted)
      state = transitionStep(state, {
        type: "fail",
        reason: "timeout",
        message: this.togetherTimeout(step, stepTimeoutMs),
      });
    else if (end.reason !== "done")
      state = transitionStep(state, { type: "fail", reason: end.reason, message: end.message });
    // Checking now would put the expectations before the actions they depend on.
    else if (!delivered) {
      // Stage action events lack runtime IDs; repeated names can only be matched in order.
      const counts = new Map(waiting.delivered);
      const unmatched = waiting.calls.filter(({ tool }) => {
        const count = counts.get(tool) ?? 0;
        if (count === 0) return true;
        counts.set(tool, count - 1);
        return false;
      });
      state = transitionStep(state, {
        type: "fail",
        reason: "error",
        message: `Stage did not deliver the turn's agent actions within ${actionsTimeoutMs}ms; unmatched runtime tool calls (total ${unmatched.length}, showing first ${MAX_ACTION_DELIVERY_DIAGNOSTIC_CALLS}; stage correlation by name): ${JSON.stringify(unmatched.slice(0, MAX_ACTION_DELIVERY_DIAGNOSTIC_CALLS))}`,
      });
    } else if (unsaved.length > 0)
      state = transitionStep(state, {
        type: "fail",
        reason: "error",
        message: `Agent did not save ${unsaved.map(([name]) => name).join(", ")} with vars_set`,
      });
    if (this.deps.recordPlaywright && state.phase !== "failed") {
      const issue = this.discrepancies.find((finding) => finding.step === step.id);
      if (issue || !this.completedReports.has(step.id))
        return transitionStep(state, {
          type: "fail",
          reason: "blocked",
          message: issue?.description ?? "Missing step_done mismatch report",
        });
    }
    return state;
  }

  // Polls the stage until the condition holds; the step's deadline bounds the wait. Returns the
  // step failure when it never holds.
  private async waitForCondition(
    lane: ExecutionLane,
    step: CompiledStep,
    signal: AbortSignal,
    laneSignal: AbortSignal,
    deadline: AbortSignal
  ): Promise<{ reason: "timeout" | "error"; message: string } | undefined> {
    const condition = step.waitFor as Exclude<CompiledStep["waitFor"], string | undefined>;
    const name = typeof condition.view === "string" ? condition.view : lane.views[0];
    if (name === undefined)
      return { reason: "error", message: `Step ${step.id} has no view to wait on` };
    const pollMs = this.deps.waitForPollMs ?? DEFAULT_WAIT_FOR_POLL_MS;
    try {
      for (;;) {
        const result = await race(
          this.track(
            this.stage!.expect(
              {
                actor: lane.actor,
                view: this.viewId(lane.actor, name),
                step: step.id,
                condition: this.stageCondition(lane.actor, condition),
              },
              signal
            )
          ),
          signal
        );
        if (result.passed) return undefined;
        await delay(pollMs, signal);
      }
    } catch (error) {
      laneSignal.throwIfAborted();
      return deadline.aborted
        ? { reason: "timeout", message: `Step ${step.id} wait_for condition did not hold in time` }
        : { reason: "error", message: message(error) };
    }
  }

  // Turns are iterated without their own race: AgentSession must end an aborted turn promptly.
  private async turn(
    lane: ExecutionLane,
    session: AgentSession,
    step: CompiledStep,
    signal: AbortSignal,
    healing: boolean
  ): Promise<TurnEnd> {
    const { actor } = lane;
    const limit = this.plan.budget?.actions;
    let end: TurnEnd | undefined;
    const source = healing ? "heal" : "main";
    const billing = healing ? (this.deps.healBilling ?? this.deps.billing) : this.deps.billing;
    const usage = (sample: Usage) =>
      this.recordUsage(
        {
          ...sample,
          model: {
            provider: null,
            model: null,
            seed: "unknown",
            billingVersion: null,
            ...session.model,
            ...sample.model,
            promptVersion: healing ? "heal-brief-v1" : "agent-brief-v1",
            promptHash: agentBriefHash,
            parameters: {
              ...session.model?.parameters,
              ...sample.model?.parameters,
              level: step.level,
            },
          },
        },
        actor,
        step.id,
        billing,
        source
      );
    let measured = false;
    const text = this.redactor.stream();
    const emitText = (value: string) => {
      if (value)
        this.log.conductor({ kind: "agent_text", by: "agent", actor, step: step.id, text: value });
    };
    const replayFailure = this.replayFailures.get(step.id);
    try {
      for await (const event of session.turn(
        buildStepInstruction(step) +
          (this.deps.recordPlaywright
            ? "\nRecord the requested user journey using semantic web tools. Use links, including those in the footer. Direct navigation is permitted only when explicitly instructed and its preconditions hold. If the requested control leads elsewhere, stop immediately and report the discrepancy. End each step with step_done({note, mismatch}), using an empty mismatch string only when everything matched. Describe all discrepancies, including those noticed before any workaround. Do not take an alternate route."
            : "") +
          (replayFailure
            ? replayFailure.attempted
              ? `\nReplay stopped: ${replayFailure.reason}. Inspect the current state before acting. Do not repeat completed mutations. Resume at the failed command, not at the start of the step. The failed command may also have taken effect; verify its outcome before retrying.`
              : `\n${replayFailure.reason}. No cached commands were sent to the stage; perform this step normally.`
            : ""),
        signal
      )) {
        if (event.kind === "text") emitText(text.push(event.text));
        else if (event.kind === "usage") {
          const { kind: _kind, ...sample } = event;
          measured = true;
          usage(sample);
        } else if (event.kind === "tool_call") {
          if (this.deps.replayCache && event.executed !== false) {
            const calls = this.cacheCalls.get(step.id) ?? [];
            calls.push({ tool: event.tool, args: event.args });
            this.cacheCalls.set(step.id, calls);
          }
          this.pump!.nudge();
          this.actions++;
          if (event.executed !== false) {
            this.laneActions.set(actor, (this.laneActions.get(actor) ?? 0) + 1);
            this.waitingTools.get(actor)?.calls.push({ id: event.id, tool: event.tool });
          }
          if (limit !== undefined && this.actions > limit)
            this.interrupt(new Interrupt("budget", `Run exceeded its budget of ${limit} actions`));
        } else {
          end = event;
          if (event.reason === "budget")
            this.interrupt(new Interrupt("budget", event.message ?? "Agent exhausted its budget"));
        }
      }
    } finally {
      emitText(text.finish());
      if (!measured && session.model)
        usage({
          inputTokens: 0,
          outputTokens: 0,
          costUnknown: true,
          costUnknownReason: "usage-unavailable",
        });
    }
    if (!end) throw new Error(`Agent turn for step ${step.id} ended without turn_end`);
    return end;
  }

  private async check(
    lane: ExecutionLane,
    step: CompiledStep,
    state: StepState,
    signal: AbortSignal,
    laneSignal: AbortSignal,
    deadline: AbortSignal,
    stepTimeoutMs: number
  ): Promise<StepState> {
    const { actor } = lane;
    this.deterministicFailures.delete(step.id);
    const always =
      lane.expectAlways ?? invariantConditions(this.plan.expectAlways, lane, this.plan.views);
    let failed: ExpectResult | undefined;
    for (const [conditions, stopOnFailure] of [
      [step.expect, true],
      [always, false],
    ] as const) {
      for (const original of conditions) {
        let result: ExpectResult;
        try {
          // Local expectations were already resolved with the step before its turn.
          const condition = stopOnFailure
            ? original
            : this.resolveVariables(original, actor, this.blackboardVars());
          const view = typeof condition.view === "string" ? condition.view : lane.views[0];
          if (
            view === undefined &&
            !["db", "logs", "github", "http"].includes(condition.type.split(".")[0])
          )
            throw new Error(`Step ${step.id} has no view to check`);
          const viewId = this.viewId(actor, view);
          const device = this.browserDevices.get(viewId);
          const visual =
            condition.type === "web.visual" &&
            typeof condition.baseline === "string" &&
            device &&
            this.deps.visualBaseline
              ? await race(
                  this.track(
                    this.deps.visualBaseline(
                      {
                        attemptId: this.runId,
                        check: condition.baseline,
                        device,
                      },
                      signal
                    )
                  ),
                  signal
                )
              : undefined;
          result = await race(
            this.track(
              this.stage!.expect(
                {
                  actor,
                  view: viewId,
                  ...(visual && { visual }),
                  step: step.id,
                  condition: this.stageCondition(actor, condition),
                },
                signal
              )
            ),
            signal
          );
        } catch (error) {
          laneSignal.throwIfAborted();
          if (failed) continue;
          return transitionStep(
            state,
            deadline.aborted
              ? { type: "fail", reason: "timeout", message: `Step exceeded ${stepTimeoutMs}ms` }
              : { type: "fail", reason: "error", message: message(error) }
          );
        }
        if (!result.passed) {
          if (stopOnFailure && /^(?:http\.|db\.|web\.(?:visual|a11y)$)/.test(original.type))
            this.deterministicFailures.add(step.id);
          failed ??= result;
          if (stopOnFailure) break;
        }
      }
    }
    return transitionStep(state, {
      type: "expect",
      result: failed ?? { passed: true, evidence: {} },
    });
  }

  private stageCondition(actor: string, condition: Condition): Condition {
    return {
      ...condition,
      ...(typeof condition.view === "string" ? { view: this.viewId(actor, condition.view) } : {}),
    };
  }

  private collectEvidenceEvent(event: RunEvent): void {
    if (
      event.kind === "action" &&
      (this.deps.recordPlaywright || event.tool === "step_done") &&
      event.by === "agent" &&
      event.ok &&
      event.step
    ) {
      const reason =
        event.tool === "step_done"
          ? event.args.mismatch
          : event.tool === "step_blocked"
            ? event.args.reason
            : undefined;
      if (typeof reason === "string") {
        if (event.tool === "step_done") this.completedReports.add(event.step);
        if (reason.trim())
          this.discrepancies.push({
            actor: event.actor,
            step: event.step,
            category: "functional",
            severity: "medium",
            description: reason.trim(),
            eventSeqs: [event.seq],
            shots: [],
          });
      }
    }
    const entries: [string | undefined, unknown][] = [];
    if (event.kind === "action" || event.kind === "heal_result") {
      entries.push([event.beforeShot, event.beforeShotMasked], [event.shot, event.shotMasked]);
      if (event.kind === "action" && event.target) {
        entries.push([event.target.crop, event.target.cropMasked]);
        if (event.target.layer === "pixel" && event.target.end)
          entries.push([event.target.end.crop, event.target.end.cropMasked]);
      }
    } else if (event.kind === "record_started" || event.kind === "record_stopped") {
      entries.push([event.index, undefined]);
    } else if (event.kind === "web_evidence") {
      entries.push([event.path, undefined]);
    } else if (
      event.kind === "expect_result" &&
      Array.isArray(event.result.evidence.artifactPaths)
    ) {
      for (const path of event.result.evidence.artifactPaths)
        if (typeof path === "string" && /^evidence\/[a-z0-9.-]+$/.test(path))
          entries.push([
            path,
            path.endsWith("-actual.png") ? event.result.evidence.shotMasked : undefined,
          ]);
    }
    for (const [path, shotMasked] of entries) {
      if (!path) continue;
      const reference = resultEvidenceSchema.safeParse({
        ...(typeof shotMasked === "boolean" && { shotMasked }),
        path: `stage/${path}`,
        actor: event.actor ?? null,
        view: event.view ?? null,
        step: event.step ?? null,
        eventSeq: event.seq,
      });
      if (reference.success && !this.resultEvidence.has(reference.data.path))
        this.resultEvidence.set(reference.data.path, reference.data);
    }
    if (
      !event.step ||
      !event.actor ||
      this.judgeInputs.has(event.step) ||
      this.reviewInputs.has(event.step)
    )
      return;
    if (
      !this.deps.reviewer &&
      !this.plan.lanes.some(
        (lane) =>
          lane.actor === event.actor &&
          lane.steps.some((step) => step.id === event.step && step.judge !== undefined)
      )
    )
      return;
    let evidence = this.stepEvidence.get(event.step);
    if (!evidence) {
      evidence = new StepEvidence();
      this.stepEvidence.set(event.step, evidence);
    }
    evidence.add(event);
  }

  private async captureStepInput(
    lane: ExecutionLane,
    step: CompiledStep,
    signal: AbortSignal,
    beforeScreenshots: NonNullable<EvidenceBundle["screenshots"]>
  ): Promise<void> {
    let views: EvidenceBundle["views"] = [];
    let screenshots: NonNullable<EvidenceBundle["screenshots"]> = [];
    const sendImages =
      (step.judge !== undefined && this.deps.judgeScreenshots !== false) ||
      (!!this.deps.reviewer && this.deps.reviewerScreenshots !== false);
    let incomplete = false;
    if (lane.views.length) {
      try {
        if (!this.stage?.captureEvidence) throw new Error("Evidence collection is unavailable");
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
        const response = await race(
          this.track(
            this.stage.captureEvidence(
              {
                actor: lane.actor,
                step: step.id,
                ...(sendImages && { screenshots: true, phase: "after" as const }),
              },
              deadline
            )
          ),
          deadline
        );
        views = response.views;
        if (sendImages)
          screenshots =
            response.screenshots ??
            views.map((v) => ({
              view: v.view,
              ...(v.shot && { shot: v.shot }),
              phase: "after",
              omitted: "stage did not return images",
            }));
        incomplete ||=
          !views.length ||
          views.some((view) => view.unavailable || !(view.text?.trim() || view.snapshot?.trim()));
      } catch {
        incomplete = true;
        if (sendImages)
          screenshots = lane.views.map((view) => ({
            view: this.viewId(lane.actor, view),
            phase: "after",
            omitted: "evidence capture unavailable",
          }));
      }
    }
    const retained = this.stepEvidence.get(step.id)?.snapshot();
    incomplete ||= !!retained?.incomplete || (!views.length && !retained?.events.length);
    // Freeze both variables and observations before a later step changes either.
    const evidence: EvidenceBundle = this.redactor.json({
      schemaVersion: 1,
      actor: lane.actor,
      step: step.id,
      method: this.replayed.has(step.id) ? "replay" : "agent",
      events: retained?.events ?? [],
      ...(retained?.omittedEvents && { omittedEvents: retained.omittedEvents }),
      views,
      incomplete,
    });
    const pixels = (shots: typeof screenshots, enabled: boolean) =>
      shots.map(({ image, ...shot }) => ({
        ...shot,
        ...(enabled && image ? { image } : {}),
        ...(!enabled && { omitted: "screenshots disabled" }),
      }));
    if (step.judge !== undefined) {
      const acceptance = this.plan.acceptance?.criteria
        .filter(({ id }) => this.plan.covers?.includes(id))
        .map(({ id, text }) => this.redactor.json({ id, text }));
      this.judgeInputs.set(step.id, {
        condition: step.judge,
        evidence: {
          ...evidence,
          ...(acceptance?.length && { acceptance }),
          ...(screenshots.length && {
            screenshots: pixels(screenshots, this.deps.judgeScreenshots !== false),
          }),
        },
      });
    }
    if (this.deps.reviewer)
      this.reviewInputs.set(step.id, {
        instruction: JSON.stringify({
          do: step.do,
          run: step.run,
          expect: step.expect,
          waitFor: step.waitFor,
          judge: step.judge,
        }),
        evidence: {
          ...evidence,
          ...((beforeScreenshots.length || screenshots.length) && {
            screenshots: pixels(
              [...beforeScreenshots, ...screenshots],
              this.deps.reviewerScreenshots !== false
            ),
          }),
        },
      });
    this.stepEvidence.delete(step.id);
  }

  private async review(external?: AbortSignal): Promise<void> {
    if (this.state.phase !== "cleanup") return;
    const originalVerdict = this.state.outcome;
    if (this.plan.tier === "T1" && originalVerdict === "passed") {
      this.reviewResults.push({
        status: "skipped",
        reason: "T1 passed; reviewer runs only on failure",
        checks: [],
        findings: [],
      });
    } else if (!this.deps.reviewer) {
      this.reviewResults.push(incompleteReview("Reviewer is unavailable", []));
    } else {
      const batches: ReviewEvidence["steps"][] = [[]];
      for (const step of this.executed) {
        const input = this.reviewInputs.get(step.id) ?? {
          instruction: JSON.stringify({ do: step.do, run: step.run, expect: step.expect }),
          evidence: {
            schemaVersion: 1 as const,
            actor: step.actor,
            step: step.id,
            method: "agent" as const,
            events: [],
            views: [],
            incomplete: true,
          },
        };
        let batch = batches.at(-1)!;
        // Leave room for the assessment envelope and nonce under the shared 256k input bound.
        if (
          batch.length &&
          (batch.length >= 32 ||
            [...batch, input].reduce((n, s) => n + evidenceImageCount(s.evidence), 0) >
              MAX_ASSESSMENT_IMAGES ||
            JSON.stringify(
              prepareVisualEvidence({ evidence: { steps: [...batch, input] } }, false).request
            ).length > 240_000)
        ) {
          batch = [];
          batches.push(batch);
        }
        batch.push(input);
      }
      for (const steps of batches) {
        const signal = AbortSignal.any([
          AbortSignal.timeout(this.deps.reviewerTimeoutMs ?? 65_000),
          this.signal,
          ...(external ? [external] : []),
        ]);
        let result: ReviewerResult;
        try {
          signal.throwIfAborted();
          result = reviewerResultSchema.parse(
            this.redactor.json(
              await race(
                this.deps.reviewer.evaluate(
                  { target: this.deps.target.url, steps, incomplete: !steps.length },
                  signal,
                  (usage) =>
                    this.recordUsage(usage, "reviewer", undefined, this.deps.billing, "reviewer")
                ),
                signal
              )
            )
          );
          if (result.status === "incomplete" && !result.checks.length)
            result = { ...result, checks: incompleteReview(result.reason, steps).checks };
        } catch {
          result = incompleteReview(
            "Reviewer call failed, was interrupted or returned invalid output",
            steps
          );
        }
        this.reviewResults.push(result);
      }
    }
    this.reviewFinished = true;
    // Cancellation can arrive during review; it must never be overwritten by a model result.
    if (this.state.phase !== "cleanup") return;
    const failed = this.reviewResults.find(
      (result) => reviewerVerdict("passed", result) === "failed"
    );
    const unresolved = this.reviewResults.find((result) => result.status === "incomplete");
    const verdict = failed
      ? reviewerVerdict(this.state.outcome, failed)
      : unresolved && this.deps.reviewer
        ? reviewerVerdict(this.state.outcome, unresolved)
        : this.state.outcome;
    const downgraded = this.state.outcome === "passed" && verdict === "failed";
    const agentDowngrade = downgraded && this.reviewResults.some(hasAgentReviewFailure);
    if (this.state.outcome !== verdict) {
      this.state = { ...this.state, outcome: verdict };
      this.reason = downgraded
        ? `Reviewer failed (${agentDowngrade ? "agent" : "product result"}): ${failed!.reason}`
        : `Reviewer incomplete: ${unresolved!.reason}`;
    }
    for (const result of this.reviewResults)
      this.log.conductor({
        kind: "reviewer_result",
        by: "conductor",
        result,
        originalVerdict,
        verdict,
        ...(agentDowngrade && { failureType: "agent" as const }),
      });
    // Withhold the entire attempt's new cache versions unless it passed the review policy.
    if (this.deps.reviewer && verdict === "passed")
      for (const [index, step] of this.executed.entries()) {
        const lane = this.lanes.find((lane) => lane.actor === step.actor);
        if (lane && this.steps[index]?.phase === "passed") this.queueCacheStep(lane, step);
      }
  }

  private async judges(): Promise<JudgeResult[]> {
    const results: JudgeResult[] = [];
    for (const original of this.executed) {
      if (original.judge === undefined) continue;
      const input = this.judgeInputs.get(original.id);
      let result: JudgeResult = {
        verdict: "inconclusive",
        reason: "No judge is available yet",
        evidence: { step: original.id },
      };
      const state = this.steps[this.executed.indexOf(original)];
      if (state?.phase !== "passed" && this.deterministicFailures.has(original.id)) {
        result = {
          verdict: "failed",
          reason: "A deterministic HTTP or database expectation failed",
          evidence: { source: "deterministic" },
        };
      } else if (state?.phase !== "passed" || input?.evidence.incomplete === true) {
        result = {
          verdict: "inconclusive",
          confidence: 0,
          reason:
            state?.phase !== "passed"
              ? "Judge skipped because the step did not pass"
              : "Judge evidence is incomplete",
          evidence: {
            source: "not-called",
            output: null,
            ...(input
              ? {
                  input: prepareVisualEvidence({ evidence: input.evidence }, false).request
                    .evidence!,
                }
              : {}),
          },
        };
      } else if (this.deps.judge && input) {
        try {
          const deadline = AbortSignal.any([
            this.signal,
            AbortSignal.timeout(this.deps.judgeTimeoutMs ?? 65_000),
          ]);
          result = await race(
            this.track(
              this.deps.judge.evaluate(input.condition, input.evidence, deadline, (usage) =>
                this.recordUsage(usage, "judge", original.id, this.deps.billing, "judge")
              )
            ),
            deadline
          );
        } catch {
          result = {
            verdict: "inconclusive",
            reason: "Judge evaluation failed",
            evidence: {
              input: prepareVisualEvidence({ evidence: input.evidence }, false).request.evidence!,
              output: null,
            },
          };
        }
      }
      if (!this.hardDenied) this.signal.throwIfAborted();
      this.judgeResults.set(original.id, result);
      this.log.conductor({
        kind: "judge_result",
        by: "conductor",
        actor: original.actor,
        step: original.id,
        condition: input?.condition ?? original.judge,
        result,
      });
      results.push(result);
      if (result.verdict === "passed") {
        const lane = this.lanes.find((lane) => lane.actor === original.actor)!;
        const index = this.executed.indexOf(original);
        if (this.steps[index]?.phase === "passed") this.queueCacheStep(lane, original);
      }
    }
    return results;
  }

  private hookContext(phase: HookContext["phase"]): HookContext {
    return {
      progress: (event) =>
        this.log.conductor({
          kind: "action",
          by: "hook",
          tool: event.hook,
          args: { phase, stage: event.stage },
          data: { ...event.details, status: event.status },
          ok: event.status !== "failed",
          ms: 0,
        }),
      runId: this.runId,
      marker: this.marker,
      attempt: this.attempt,
      phase,
      leases: Object.fromEntries(
        this.leases.flatMap((lease) => {
          const owners = new Set([
            lease.actor,
            ...(lease.allocations ?? []).map((item) => item.actor),
            ...this.lanes.filter((lane) => lane.spec.lease !== undefined).map((l) => l.actor),
          ]);
          return [...owners].map((actor) => [
            actor,
            {
              ...lease,
              actor,
              allocations: (lease.allocations ?? []).filter((item) => item.actor === actor),
              resources: {
                ...this.namedResources(lease, actor),
                ...Object.fromEntries(
                  (lease.allocations ?? [])
                    .filter((item) => item.actor === actor)
                    .map((item) => [item.resource, item.value])
                ),
              },
            },
          ]);
        })
      ),
      stage: this.hookStage!,
      vars: structuredClone(this.vars),
      target: { ...this.deps.target },
      views: structuredClone(this.plan.views),
      actors: Object.fromEntries(
        this.plan.lanes.map((lane) => [
          lane.actor,
          { ...structuredClone(lane.spec), id: lane.actor },
        ])
      ),
      stageViews: Object.fromEntries(
        this.lanes.map((lane) => [
          lane.actor,
          Object.fromEntries(lane.views.map((view) => [view, this.viewId(lane.actor, view)])),
        ])
      ),
    };
  }

  // Hook calls, which belong to no lane, see the first lane's resources and no `self`.
  private resolveVariables<T>(value: T, actor?: string, vars: Readonly<JsonObject> = this.vars): T {
    const subject = actor ?? this.lanes[0]!.actor;
    const lease = this.leases[0];
    const named = lease && this.namedResources(lease, subject);
    const leased = leaseVariables(
      lease && { ...lease, resources: named! },
      undefined,
      subject,
      this.marker
    );
    // `self` is the actor's own named lease, so a view shared by several actors can address each one's resource.
    const own = actor && this.lanes.find((lane) => lane.actor === actor)?.spec.lease;
    if (own && named && Object.hasOwn(named, own) && Object.hasOwn(leased, own))
      leased.self = leased[own]!;
    return resolveVars(value, vars, { run: { marker: this.marker }, lease: leased });
  }

  // One atomic lease holds every actor's named resources; each belongs to the actors that
  // declared it, and one no lane declared (the flow's) to the lease's actor.
  private namedOwners(fallback: string, resource: string): string[] {
    const owners = this.lanes
      .filter((lane) => lane.spec.lease === resource)
      .map((lane) => lane.actor);
    return owners.length > 0 ? owners : [fallback];
  }

  private namedResources(lease: Lease, actor: string): JsonObject {
    return Object.fromEntries(
      Object.entries(lease.resources).filter(([resource]) =>
        this.namedOwners(lease.actor, resource).includes(actor)
      )
    );
  }

  private mergeHookVars(result: HookResult | void): void {
    this.vars = { ...this.vars, ...structuredClone(result?.vars ?? {}) };
  }

  // Cleanup never receives the attempt signal: cancellation must not skip releasing resources.
  private async releaseLease(lease: Lease): Promise<void> {
    try {
      await this.deps.leases.release(lease);
    } catch (error) {
      if (!(error instanceof StaleLeaseError)) throw error;
    }
  }

  private readonly cleanupActions: Record<CleanupAction, () => Promise<void>> = {
    teardown: async () => {
      const hooks = this.setupStarted ? this.plan.hooks.teardown : [];
      await settleAll([
        () => this.stopActiveWork(),
        ...hooks.map((call) => async () => {
          // Expired resources may already belong to another run. User cancellation
          // still permits teardown; expiry cancels it independently of work.
          this.leaseDeadline.signal.throwIfAborted();
          const result = await this.deps.hooks.run(
            this.resolveVariables(call),
            this.hookContext("teardown"),
            this.leaseDeadline.signal
          );
          this.mergeHookVars(result);
        }),
      ]);
    },
    release_leases: async () => {
      clearTimeout(this.leaseTimer);
      await settleAll(this.leases.map((lease) => () => this.releaseLease(lease)));
    },
    flush_artifacts: async () => {
      const stage = this.stage;
      if (!stage) return;
      const failures: unknown[] = [];
      if (this.recording)
        await stage.recordStop({ views: "all" }).catch((error: unknown) => failures.push(error));
      await stage
        .flushArtifacts({ destination: this.deps.artifacts(this.runId) })
        .catch((error: unknown) => failures.push(error));
      if (failures.length) throw new AggregateError(failures, failures.map(message).join(", "));
    },
    dispose_stage: async () => {
      const sessions = [
        ...[...this.sessions.values()].map(({ session }) => session),
        ...this.strays,
      ];
      this.sessions.clear();
      this.strays.clear();
      const closing = [...this.closing];
      this.closing.clear();
      await settleAll([
        ...closing.map(([closed, actor]) => async () => {
          const timeoutMs = this.deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
          if (!(await settlesWithin(closed, timeoutMs)))
            throw new Error(`Agent session for ${actor} did not close within ${timeoutMs}ms`);
        }),
        async () => {
          if (this.closeFailures.length > 0)
            throw new Error(this.closeFailures.splice(0).join("; "));
        },
        ...sessions.map((session) => () => session.close()),
        ...(this.pump
          ? [() => this.pump!.stop(this.deps.eventGraceMs ?? DEFAULT_EVENT_GRACE_MS)]
          : []),
        async () => {
          this.stageLifetime.abort();
        },
        ...(this.handle ? [() => this.handle!.asyncDispose()] : []),
      ]);
    },
  };

  private async cleanup(external?: AbortSignal): Promise<AttemptRecord> {
    while (this.state.phase === "cleanup") {
      const action = this.state.pendingCleanup[0];
      this.currentAction = action;
      const failures: string[] = [];
      try {
        await this.cleanupActions[action]();
      } catch (cause) {
        failures.push(message(cause));
      }
      // Checked again after each wait, so no release starts unseen before the acknowledgement.
      while (this.lateReleases.size > 0) await Promise.allSettled([...this.lateReleases]);
      failures.push(...this.lateFailures.splice(0));
      if (action === "dispose_stage") this.stageFinishedAt = this.deps.clock.now();
      this.currentAction = undefined;
      const error = failures.length > 0 ? failures.join("; ") : undefined;
      this.advance({ type: "cleanup_done", action, ...(error !== undefined && { error }) });
    }
    clearTimeout(this.leaseTimer);
    this.cleanedUp = true;
    const result =
      this.state.phase === "finished"
        ? { verdict: this.state.verdict, cleanupErrors: this.state.cleanupErrors }
        : this.state.previousAttempts.at(-1)!;
    const cleanupErrors = result.cleanupErrors.map((failure) => ({
      action: failure.action,
      message: this.redactor.text(failure.message),
    }));
    this.deps.onCleanup?.(this.runId, cleanupErrors.length === 0);
    const usage: RunUsage = {
      ...this.usage,
      actions: this.actions,
      minutes: Math.max(0, this.deps.clock.now() - this.startedAt) / 60_000,
      ...(this.deps.placement === "e2b" &&
        this.stageStartedAt !== undefined && {
          e2bMinutes:
            Math.max(0, (this.stageFinishedAt ?? this.deps.clock.now()) - this.stageStartedAt) /
            60_000,
        }),
    };
    await this.finishCacheWrites(external);
    const reason =
      this.redactor.text(
        [
          ...(this.reason === undefined || result.verdict === "passed" ? [] : [this.reason]),
          ...cleanupErrors.map((failure) => `${failure.action} failed: ${failure.message}`),
        ].join("; ")
      ) || undefined;
    this.log.conductor({
      kind: "run_finished",
      by: "conductor",
      verdict: result.verdict,
      ...(reason !== undefined && { reason }),
    });
    await this.log.flush();
    await this.deps.store.finishRun(this.runId, {
      usage,
      ...(this.budgetExceeded && { errorReason: "budget" as const }),
      ...(this.blockedStep &&
        result.verdict === "error" &&
        cleanupErrors.length === 0 &&
        !this.budgetExceeded && { outcome: "blocked" as const }),
      ...(this.resultEvidence.size && { evidence: [...this.resultEvidence.values()] }),
      verdict: result.verdict,
      finishedAt: this.deps.clock.now(),
      findings: [
        ...this.discrepancies,
        ...this.reviewResults.flatMap((result) =>
          result.status === "completed" ? result.findings : []
        ),
      ],
      ...(reason !== undefined && { reason }),
    });
    return {
      runId: this.runId,
      attempt: this.attempt,
      usage,
      ...(this.budgetExceeded && { errorReason: "budget" as const }),
      verdict: result.verdict,
      ...(this.retryOf !== undefined && { retryOf: this.retryOf }),
      ...(reason !== undefined && { reason }),
      cleanupErrors,
      ...(this.infrastructureFailure && { infrastructureFailure: this.infrastructureFailure }),
    };
  }
}

// Stops waiting when the signal aborts; a value the work yields afterwards goes to `adopt`.
function race<T>(work: Promise<T>, signal: AbortSignal, adopt?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
      // A failure after the interruption changes nothing: the attempt is already ending.
      if (adopt) work.then(adopt, () => {});
      else void work.catch(() => {});
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

async function settlesWithin(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    work.then(
      () => true,
      () => true
    ),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs))),
  ]);
  clearTimeout(timer);
  return settled;
}

// Runs every operation even when an earlier one fails, then reports all failures together.
async function settleAll(operations: readonly (() => Promise<unknown>)[]): Promise<void> {
  const failures: string[] = [];
  for (const operation of operations) {
    try {
      await operation();
    } catch (error) {
      failures.push(message(error));
    }
  }
  if (failures.length > 0) throw new Error(failures.join("; "));
}

export function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (!match) throw new Error(`Invalid duration: ${value}`);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"];
  return Number(match[1]) * unit;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Resolve only explicit vars references, without exposing the rest of hook context.
function resolveVars<T>(value: T, vars: Readonly<JsonObject>, context: JsonObject): T {
  if (typeof value === "string")
    return value.replace(/{{\s*((?:vars|lease|run)\.[\w.-]+)\s*}}/g, (_, path: string) => {
      let resolved: unknown = { ...context, vars };
      for (const key of path.split(".")) {
        if (resolved === null || typeof resolved !== "object" || !Object.hasOwn(resolved, key))
          throw new Error(`Unknown variable: ${path}`);
        resolved = (resolved as Record<string, unknown>)[key];
      }
      return typeof resolved === "string" ? resolved : JSON.stringify(resolved);
    }) as T;
  if (Array.isArray(value))
    return value.map((item: unknown) => resolveVars(item, vars, context)) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveVars(item, vars, context)])
    ) as T;
  return value;
}

function storageSecrets(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(storageSecrets);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "value" && typeof item === "string" && item.length >= 8 ? [item] : storageSecrets(item)
  );
}
