import type { ExpectResult } from "./protocol";

export type StepFailure = "expect" | "blocked" | "timeout" | "budget" | "error" | "canceled";
export type StepState =
  | { readonly phase: "waiting" | "agent" | "checking" | "passed" | "replaying" | "healing" }
  | { readonly phase: "failed"; readonly reason: StepFailure; readonly message?: string };

export type StepEvent =
  | { type: "start" }
  | { type: "heal" }
  | { type: "replay" }
  | { type: "replay_done" }
  | { type: "replay_fallback" | "replay_armed" }
  | { type: "step_done" }
  | { type: "expect"; result: ExpectResult }
  | { type: "fail"; reason: Exclude<StepFailure, "expect">; message?: string };

export function createStepState(): StepState {
  return { phase: "waiting" };
}

export function transitionStep(state: StepState, event: StepEvent): StepState {
  if (state.phase === "agent" && event.type === "heal") return { phase: "healing" };
  if (state.phase === "agent" && event.type === "replay") return { phase: "replaying" };
  if (state.phase === "replaying" && event.type === "replay_done") return { phase: "checking" };
  if (
    state.phase === "replaying" &&
    (event.type === "replay_fallback" || event.type === "replay_armed")
  )
    return { phase: "agent" };
  if (state.phase === "waiting" && event.type === "start") return { phase: "agent" };
  if ((state.phase === "agent" || state.phase === "healing") && event.type === "step_done")
    return { phase: "checking" };
  if (state.phase === "checking" && event.type === "expect") {
    return event.result.passed
      ? { phase: "passed" }
      : { phase: "failed", reason: "expect", message: event.result.reason };
  }
  if (
    (state.phase === "agent" ||
      state.phase === "checking" ||
      state.phase === "replaying" ||
      state.phase === "healing") &&
    event.type === "fail"
  ) {
    return { phase: "failed", reason: event.reason, message: event.message };
  }
  throw new Error(`Invalid step transition: ${state.phase} / ${event.type}`);
}
