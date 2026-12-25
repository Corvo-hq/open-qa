import type { JudgeResult, RunPhase, Verdict } from "./protocol";
import type { StepState } from "./step-state";
import { deriveVerdict } from "./verdict";

export const CLEANUP_ACTIONS = [
  "teardown",
  "release_leases",
  "flush_artifacts",
  "dispose_stage",
] as const;
export type CleanupAction = (typeof CLEANUP_ACTIONS)[number];
export interface CleanupFailure {
  readonly action: CleanupAction;
  readonly message: string;
}
export interface AttemptResult {
  readonly verdict: Verdict;
  readonly cleanupErrors: readonly CleanupFailure[];
}
interface RunContext {
  readonly attempt: 1 | 2;
  readonly retries?: 0 | 1;
  readonly previousAttempts: readonly AttemptResult[];
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
}
export type RunState = RunContext &
  (
    | { readonly phase: Exclude<RunPhase, "cleanup" | "finished"> }
    | {
        readonly phase: "cleanup";
        readonly outcome: Verdict;
        readonly pendingCleanup: readonly CleanupAction[];
        readonly cleanupErrors: readonly CleanupFailure[];
      }
    | {
        readonly phase: "finished";
        readonly verdict: Verdict;
        readonly cleanupErrors: readonly CleanupFailure[];
      }
  );

// These are conductor inputs, distinct from the append-only protocol RunEvent log.
export type RunEventInput =
  | { type: "start" | "stage_ready" | "lease_acquired" | "setup_done" | "steps_done" }
  | { type: "judged"; steps: readonly StepState[]; judges: readonly JudgeResult[] }
  | { type: "error" | "timeout" | "budget" | "cancel" | "tick" }
  | { type: "cleanup_done"; action: CleanupAction; error?: string };

export function createRunState(options: {
  now: number;
  timeoutMs?: number;
  retries?: 0 | 1;
}): RunState {
  return {
    phase: "queued",
    attempt: 1,
    retries: options.retries ?? 1,
    previousAttempts: [],
    timeoutMs: options.timeoutMs,
    deadlineAt: options.timeoutMs === undefined ? undefined : options.now + options.timeoutMs,
  };
}

const nextPhase = {
  queued: { on: "start", to: "provisioning" },
  provisioning: { on: "stage_ready", to: "leasing" },
  leasing: { on: "lease_acquired", to: "setup" },
  setup: { on: "setup_done", to: "running" },
  running: { on: "steps_done", to: "judging" },
} as const;

export function transitionRun(state: RunState, event: RunEventInput, now: number): RunState {
  if (state.phase === "finished") return invalid(state, event);
  if (event.type === "cancel") return enterCleanup(state, "canceled");
  if (event.type === "budget" && state.phase === "cleanup" && state.outcome === "failed")
    return state;
  if (event.type === "error" || event.type === "timeout" || event.type === "budget")
    return enterCleanup(state, "error");
  if (state.phase === "cleanup") {
    if (event.type === "tick") return state;
    if (event.type !== "cleanup_done") return invalid(state, event);
    return acknowledgeCleanup(state, event, now);
  }
  // Reject malformed ordering even when the deadline has elapsed.
  const next = state.phase === "judging" ? undefined : nextPhase[state.phase];
  if (
    event.type !== "tick" &&
    !(state.phase === "judging" && event.type === "judged") &&
    event.type !== next?.on
  )
    return invalid(state, event);
  if (state.deadlineAt !== undefined && now >= state.deadlineAt)
    return enterCleanup(state, "error");
  if (event.type === "tick") return state;
  if (event.type === "judged") return enterCleanup(state, deriveVerdict(event.steps, event.judges));
  if (next) return { ...state, phase: next.to };
  return invalid(state, event);
}

function acknowledgeCleanup(
  state: Extract<RunState, { phase: "cleanup" }>,
  event: Extract<RunEventInput, { type: "cleanup_done" }>,
  now: number
): RunState {
  if (event.action !== state.pendingCleanup[0])
    throw new Error(
      `Invalid cleanup action: expected ${state.pendingCleanup[0]}, received ${event.action}`
    );
  const cleanupErrors =
    event.error === undefined
      ? state.cleanupErrors
      : [...state.cleanupErrors, { action: event.action, message: event.error }];
  const outcome =
    event.error !== undefined && state.outcome !== "canceled" ? "error" : state.outcome;
  const pendingCleanup = state.pendingCleanup.slice(1);
  if (pendingCleanup.length > 0) return { ...state, outcome, pendingCleanup, cleanupErrors };
  if (outcome === "failed" && state.attempt === 1 && state.retries !== 0) {
    return {
      ...createRunState({ now, timeoutMs: state.timeoutMs, retries: state.retries }),
      attempt: 2,
      previousAttempts: [...state.previousAttempts, { verdict: outcome, cleanupErrors }],
    };
  }
  return { ...runContext(state), phase: "finished", verdict: outcome, cleanupErrors };
}

// An attempt whose event log could not be stored ends the run as an error, like a cleanup
// failure: a cancellation stays canceled, and a pending retry is dropped because only a failed
// attempt with a complete record is retried. Applies to the state its last cleanup left.
export function failEventLog(state: RunState): Extract<RunState, { phase: "finished" }> {
  if (state.phase === "finished")
    return { ...state, verdict: state.verdict === "canceled" ? "canceled" : "error" };
  const retried = state.previousAttempts.at(-1);
  if (state.phase !== "queued" || state.attempt !== 2 || !retried)
    throw new Error(`Invalid event log failure in phase ${state.phase}`);
  return {
    ...runContext(state),
    attempt: 1,
    previousAttempts: state.previousAttempts.slice(0, -1),
    phase: "finished",
    verdict: "error",
    cleanupErrors: retried.cleanupErrors,
  };
}

function runContext(state: RunState): RunContext {
  return {
    attempt: state.attempt,
    retries: state.retries,
    previousAttempts: state.previousAttempts,
    timeoutMs: state.timeoutMs,
    deadlineAt: state.deadlineAt,
  };
}
function enterCleanup(state: Exclude<RunState, { phase: "finished" }>, outcome: Verdict): RunState {
  if (state.phase === "cleanup")
    return { ...state, outcome: state.outcome === "canceled" ? "canceled" : outcome };
  return {
    ...runContext(state),
    phase: "cleanup",
    outcome,
    pendingCleanup: [...CLEANUP_ACTIONS],
    cleanupErrors: [],
  };
}
function invalid(state: RunState, event: RunEventInput): never {
  throw new Error(`Invalid run transition: ${state.phase} / ${event.type}`);
}
