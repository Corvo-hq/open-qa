import type { JudgeResult, Verdict } from "./protocol";
import type { StepState } from "./step-state";

export function deriveVerdict(
  steps: readonly StepState[],
  judges: readonly JudgeResult[] = []
): Verdict {
  if (steps.some((step) => step.phase === "failed" && step.reason === "canceled"))
    return "canceled";
  if (
    steps.length === 0 ||
    steps.some(
      (step) => step.phase !== "passed" && (step.phase !== "failed" || step.reason !== "expect")
    )
  )
    return "error";
  if (
    steps.some((step) => step.phase === "failed") ||
    judges.some((judge) => judge.verdict === "failed")
  )
    return "failed";
  if (judges.some((judge) => judge.verdict === "inconclusive")) return "inconclusive";
  return "passed";
}
