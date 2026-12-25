import { describe, expect, it } from "vitest";
import { FakeClock } from "./testing";
import type { RunPhase } from "./protocol";
import {
  CLEANUP_ACTIONS,
  createRunState,
  failEventLog,
  transitionRun,
  type RunEventInput,
  type RunState,
} from "./run-state";

const progress = ["start", "stage_ready", "lease_acquired", "setup_done", "steps_done"] as const;
const phases: RunPhase[] = [
  "queued",
  "provisioning",
  "leasing",
  "setup",
  "running",
  "judging",
  "cleanup",
  "finished",
];
const interrupts = ["error", "timeout", "budget", "cancel"] as const;
const judged: RunEventInput = { type: "judged", steps: [{ phase: "passed" }], judges: [] };
const events: RunEventInput[] = [
  ...progress.map((type) => ({ type })),
  judged,
  ...interrupts.map((type) => ({ type })),
  { type: "cleanup_done", action: "teardown" },
  { type: "tick" },
];

function at(phase: RunPhase, clock = new FakeClock()): RunState {
  let state = createRunState({ now: clock.now(), timeoutMs: 100 });
  if (phase === "queued") return state;
  for (const type of progress) {
    state = transitionRun(state, { type }, clock.now());
    if (state.phase === phase) return state;
  }
  state = transitionRun(state, judged, clock.now());
  if (phase === "cleanup") return state;
  return clean(state, clock);
}
function clean(state: RunState, clock = new FakeClock()): RunState {
  for (const action of CLEANUP_ACTIONS)
    state = transitionRun(state, { type: "cleanup_done", action }, clock.now());
  return state;
}

function target(phase: RunPhase, event: RunEventInput): RunPhase | undefined {
  if (phase === "finished") return undefined;
  if (interrupts.some((type) => type === event.type)) return "cleanup";
  if (phase === "cleanup")
    return event.type === "cleanup_done" || event.type === "tick" ? "cleanup" : undefined;
  if (event.type === "tick") return phase;
  const index = phases.indexOf(phase);
  if (event.type === progress[index]) return phases[index + 1];
  if (phase === "judging" && event.type === "judged") return "cleanup";
  return undefined;
}

describe("run transitions", () => {
  for (const phase of phases) {
    for (const event of events) {
      it(`${phase} / ${event.type}`, () => {
        const input = Object.freeze(at(phase));
        const expected = target(phase, event);
        if (!expected)
          expect(() => transitionRun(input, event, 0)).toThrow("Invalid run transition");
        else if (event.type === "tick") expect(transitionRun(input, event, 0)).toBe(input);
        else expect(transitionRun(input, event, 0).phase).toBe(expected);
      });
    }
  }
  it("finishes the success path only after all cleanup actions", () => {
    const state = clean(at("cleanup"));
    expect(state).toMatchObject({ phase: "finished", verdict: "passed", attempt: 1 });
    expect(() =>
      transitionRun(at("cleanup"), { type: "cleanup_done", action: "dispose_stage" }, 0)
    ).toThrow("Invalid cleanup action");
  });
  for (const phase of phases.filter((phase) => phase !== "finished")) {
    for (const type of interrupts) {
      it(`requires teardown after ${type} in ${phase}`, () => {
        const state = transitionRun(at(phase), { type }, 0);
        expect(state).toMatchObject({ phase: "cleanup", pendingCleanup: CLEANUP_ACTIONS });
        expect(clean(state)).toMatchObject({
          phase: "finished",
          verdict: type === "cancel" ? "canceled" : "error",
        });
      });
    }
  }
  for (const phase of phases.slice(0, 6)) {
    it(`uses FakeClock to time out ${phase} at the deadline`, () => {
      const clock = new FakeClock();
      const state = at(phase, clock);
      clock.advance(99);
      expect(transitionRun(state, { type: "tick" }, clock.now()).phase).toBe(phase);
      clock.advance(1);
      const timedOut = transitionRun(state, { type: "tick" }, clock.now());
      expect(timedOut).toMatchObject({ phase: "cleanup", outcome: "error" });
      clock.advance(1000);
      expect(clean(timedOut, clock)).toMatchObject({ phase: "finished", verdict: "error" });
    });
  }
  it("does not accept late success after the deadline; cancellation wins", () => {
    expect(transitionRun(at("judging"), judged, 100)).toMatchObject({
      phase: "cleanup",
      outcome: "error",
    });
    expect(transitionRun(at("running"), { type: "cancel" }, 100)).toMatchObject({
      phase: "cleanup",
      outcome: "canceled",
    });
  });
  it("supports runs without a deadline", () => {
    expect(transitionRun(createRunState({ now: 0 }), { type: "tick" }, 100000).phase).toBe(
      "queued"
    );
  });
  it("ignores ticks after the deadline without changing cleanup progress or errors", () => {
    const clock = new FakeClock();
    const state = transitionRun(
      at("cleanup", clock),
      { type: "cleanup_done", action: "teardown", error: "Teardown failed" },
      clock.now()
    );
    clock.advance(1000);
    expect(transitionRun(state, { type: "tick" }, clock.now())).toBe(state);
    let completed = state;
    for (const action of CLEANUP_ACTIONS.slice(1))
      completed = transitionRun(completed, { type: "cleanup_done", action }, clock.now());
    expect(completed).toMatchObject({
      phase: "finished",
      verdict: "error",
      cleanupErrors: [{ action: "teardown", message: "Teardown failed" }],
    });
  });
  it("never resets completed cleanup on cancellation or error", () => {
    let state = transitionRun(at("cleanup"), { type: "cleanup_done", action: "teardown" }, 0);
    state = transitionRun(state, { type: "cancel" }, 0);
    state = transitionRun(state, { type: "error" }, 0);
    expect(state).toMatchObject({
      phase: "cleanup",
      outcome: "canceled",
      pendingCleanup: CLEANUP_ACTIONS.slice(1),
    });
    for (const action of CLEANUP_ACTIONS.slice(1))
      state = transitionRun(state, { type: "cleanup_done", action }, 0);
    expect(state).toMatchObject({ phase: "finished", verdict: "canceled" });
  });
  for (const action of CLEANUP_ACTIONS) {
    it(`continues cleanup after ${action} fails`, () => {
      let state = at("cleanup");
      for (const current of CLEANUP_ACTIONS) {
        state = transitionRun(
          state,
          {
            type: "cleanup_done",
            action: current,
            ...(current === action ? { error: "Cleanup failed" } : {}),
          },
          0
        );
      }
      expect(state).toMatchObject({
        phase: "finished",
        verdict: "error",
        cleanupErrors: [{ action, message: "Cleanup failed" }],
      });
    });
  }
  it("retries a failed run once, after cleanup, with a fresh deadline", () => {
    const clock = new FakeClock();
    const failed: RunEventInput = {
      type: "judged",
      steps: [{ phase: "failed", reason: "expect" }],
      judges: [],
    };
    let state = transitionRun(at("judging"), failed, 0);
    clock.advance(50);
    state = clean(state, clock);
    expect(state).toMatchObject({
      phase: "queued",
      attempt: 2,
      deadlineAt: 150,
      previousAttempts: [{ verdict: "failed" }],
    });
    for (const type of progress) state = transitionRun(state, { type }, clock.now());
    state = clean(transitionRun(state, failed, clock.now()), clock);
    expect(state).toMatchObject({ phase: "finished", verdict: "failed", attempt: 2 });
  });
  it("can pass on retry without losing the first failure", () => {
    let state = clean(
      transitionRun(
        at("judging"),
        { type: "judged", steps: [{ phase: "failed", reason: "expect" }], judges: [] },
        0
      )
    );
    for (const type of progress) state = transitionRun(state, { type }, 0);
    expect(clean(transitionRun(state, judged, 0))).toMatchObject({
      phase: "finished",
      verdict: "passed",
      attempt: 2,
      previousAttempts: [{ verdict: "failed" }],
    });
  });
  it("retries judge failures too, but never retries inconclusive or incomplete runs", () => {
    for (const verdict of ["failed", "inconclusive"] as const) {
      const state = clean(
        transitionRun(
          at("judging"),
          { ...judged, judges: [{ verdict, reason: "Judge decision", evidence: {} }] },
          0
        )
      );
      expect(state.phase).toBe(verdict === "failed" ? "queued" : "finished");
    }
    expect(
      clean(
        transitionRun(at("judging"), { type: "judged", steps: [{ phase: "agent" }], judges: [] }, 0)
      )
    ).toMatchObject({ phase: "finished", verdict: "error" });
  });
  it("ends the run as an error when the event log fails, dropping a pending retry", () => {
    expect(failEventLog(at("finished"))).toMatchObject({ phase: "finished", verdict: "error" });
    const canceled = clean(transitionRun(at("running"), { type: "cancel" }, 0));
    expect(failEventLog(canceled)).toMatchObject({ phase: "finished", verdict: "canceled" });
    const failed = transitionRun(
      at("judging"),
      { type: "judged", steps: [{ phase: "failed", reason: "expect" }], judges: [] },
      0
    );
    const retrying = clean(failed);
    expect(retrying.phase).toBe("queued");
    expect(failEventLog(retrying)).toEqual({
      phase: "finished",
      verdict: "error",
      attempt: 1,
      retries: 1,
      previousAttempts: [],
      cleanupErrors: [],
      timeoutMs: 100,
      deadlineAt: 100,
    });
    for (const phase of ["queued", "running", "cleanup"] as const)
      expect(() => failEventLog(at(phase))).toThrow(/Invalid event log failure/);
  });
});
