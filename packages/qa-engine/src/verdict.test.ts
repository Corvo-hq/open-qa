import { describe, expect, it } from "vitest";
import type { JudgeResult, Verdict } from "./protocol";
import type { StepState } from "./step-state";
import { deriveVerdict } from "./verdict";

describe("verdict derivation", () => {
  const judge = (verdict: JudgeResult["verdict"]): JudgeResult => ({
    verdict,
    reason: "Decision",
    evidence: {},
  });
  const cases: { steps: StepState[]; judges?: JudgeResult[]; verdict: Verdict }[] = [
    { steps: [{ phase: "passed" }], verdict: "passed" },
    { steps: [{ phase: "passed" }], judges: [judge("passed")], verdict: "passed" },
    { steps: [{ phase: "failed", reason: "expect" }], verdict: "failed" },
    { steps: [{ phase: "passed" }], judges: [judge("failed")], verdict: "failed" },
    { steps: [{ phase: "passed" }], judges: [judge("inconclusive")], verdict: "inconclusive" },
    {
      steps: [{ phase: "failed", reason: "expect" }],
      judges: [judge("inconclusive")],
      verdict: "failed",
    },
    { steps: [], verdict: "error" },
    ...(["waiting", "agent", "checking", "replaying", "healing"] as const).map((phase) => ({
      steps: [{ phase }],
      verdict: "error" as const,
    })),
    ...(["blocked", "timeout", "budget", "error"] as const).map((reason) => ({
      steps: [
        { phase: "failed" as const, reason },
        { phase: "failed" as const, reason: "expect" as const },
      ],
      verdict: "error" as const,
    })),
    {
      steps: [
        { phase: "failed", reason: "canceled" },
        { phase: "failed", reason: "error" },
      ],
      verdict: "canceled",
    },
  ];
  it.each(cases)("derives $verdict from $steps / $judges", ({ steps, judges, verdict }) => {
    expect(deriveVerdict(steps, judges)).toBe(verdict);
  });
});
