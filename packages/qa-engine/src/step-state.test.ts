import { describe, expect, it } from "vitest";
import { createStepState, transitionStep, type StepEvent, type StepState } from "./step-state";

const events: StepEvent[] = [
  { type: "start" },
  { type: "heal" },
  { type: "replay" },
  { type: "replay_done" },
  { type: "replay_fallback" },
  { type: "replay_armed" },
  { type: "step_done" },
  { type: "expect", result: { passed: true, evidence: {} } },
  { type: "expect", result: { passed: false, evidence: {} } },
  ...(["blocked", "timeout", "budget", "error", "canceled"] as const).map((reason) => ({
    type: "fail" as const,
    reason,
  })),
];
const phases: StepState["phase"][] = [
  "waiting",
  "agent",
  "checking",
  "passed",
  "failed",
  "replaying",
  "healing",
];

function state(phase: StepState["phase"]): StepState {
  return phase === "failed" ? { phase, reason: "expect" } : { phase };
}

function target(phase: StepState["phase"], event: StepEvent): StepState["phase"] | undefined {
  if (phase === "agent" && event.type === "heal") return "healing";
  if (phase === "agent" && event.type === "replay") return "replaying";
  if (phase === "replaying" && event.type === "replay_done") return "checking";
  if (phase === "replaying" && (event.type === "replay_fallback" || event.type === "replay_armed"))
    return "agent";
  if (phase === "waiting" && event.type === "start") return "agent";
  if ((phase === "agent" || phase === "healing") && event.type === "step_done") return "checking";
  if (phase === "checking" && event.type === "expect")
    return event.result.passed ? "passed" : "failed";
  if (["agent", "checking", "replaying", "healing"].includes(phase) && event.type === "fail")
    return "failed";
  return undefined;
}

describe("step transitions", () => {
  it("starts waiting", () => expect(createStepState()).toEqual({ phase: "waiting" }));
  for (const phase of phases) {
    for (const [index, event] of events.entries()) {
      it(`${phase} / ${event.type} ${index}`, () => {
        const input = Object.freeze(state(phase));
        const expected = target(phase, event);
        if (!expected)
          expect(() => transitionStep(input, event)).toThrow("Invalid step transition");
        else expect(transitionStep(input, event).phase).toBe(expected);
      });
    }
  }
  it("preserves expect failures separately from execution failures", () => {
    expect(
      transitionStep(
        { phase: "checking" },
        {
          type: "expect",
          result: { passed: false, evidence: {}, reason: "Missing heading" },
        }
      )
    ).toEqual({ phase: "failed", reason: "expect", message: "Missing heading" });
    expect(
      transitionStep(
        { phase: "agent" },
        {
          type: "fail",
          reason: "blocked",
          message: "Login unavailable",
        }
      )
    ).toEqual({ phase: "failed", reason: "blocked", message: "Login unavailable" });
  });
});
