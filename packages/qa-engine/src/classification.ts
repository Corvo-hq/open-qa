import { hasAgentReviewFailure } from "./reviewer";
import type {
  ReviewerResult,
  Verdict,
  Classification,
  FailureCategory,
  ClassificationRecord,
} from "./protocol";
import { classificationSchema, FAILURE_CATEGORIES } from "./protocol";

/** Only this port's adapter may inspect the source diff. Actors/reviewers stay black box. */
export interface Classifier {
  classify(
    context: { gitDiff: string; failure: string },
    signal?: AbortSignal
  ): Promise<{
    category: "product-bug" | "test-case";
    confidence: number;
    reason: string;
  }>;
}
export interface ClassificationStore {
  getClassification(runId: string): Promise<ClassificationRecord | undefined>;
  saveClassification(runId: string, value: Classification): Promise<void>;
  labelClassification(
    runId: string,
    input: { category: FailureCategory; reason: string; modifiedBy: string }
  ): Promise<ClassificationRecord>;
}
export interface FailureContext {
  verdict?: Verdict;
  errorReason?: "budget";
  infrastructureFailure: boolean;
  /** True only for a successful automatic retry against the same verified target revision. */
  sameVersionRetryPassed: boolean;
  reviews: readonly ReviewerResult[];
  gitDiff: string | null;
  gitDiffUnavailableReason?: string;
  failure: string;
}
export async function classifyFailure(
  context: FailureContext,
  model: Classifier,
  signal?: AbortSignal
): Promise<Classification> {
  const rule = (category: FailureCategory, reason: string): Classification => ({
    category,
    reason,
    confidence: 1,
    source: "rule",
  });
  if (
    context.errorReason === "budget" &&
    (context.verdict === undefined ||
      context.verdict === "error" ||
      context.verdict === "inconclusive")
  )
    return rule("env", "Run budget exhausted");
  if (context.infrastructureFailure)
    return rule("env", "Provisioning, lease, setup or target health failed");
  if (context.sameVersionRetryPassed)
    return rule("flaky", "Automatic retry passed against the same target revision");
  if (!context.reviews.length || context.reviews.some(hasAgentReviewFailure))
    return rule(
      "agent",
      "Reviewer could not confirm the instructions, evidence and wait conditions"
    );
  const fallback = (reason: string): Classification => ({
    category: "test-case",
    confidence: 0,
    reason,
    source: "fallback",
  });
  if (context.gitDiff === null || !context.gitDiff.trim())
    return fallback(
      context.gitDiffUnavailableReason ?? "No verified last-passed source diff is available"
    );
  try {
    const result = classificationSchema.parse({
      ...(await model.classify({ gitDiff: context.gitDiff, failure: context.failure }, signal)),
      source: "model",
    });
    if (!["product-bug", "test-case"].includes(result.category) || result.confidence < 0.8)
      return fallback("Classifier confidence below 0.8 or invalid model category");
    return result;
  } catch {
    return fallback("Classifier unavailable or returned an invalid response");
  }
}
export function classificationMetrics(
  rows: readonly { expected: FailureCategory; predicted: FailureCategory }[]
) {
  return Object.fromEntries(
    FAILURE_CATEGORIES.map((category) => {
      const tp = rows.filter(
        (row) => row.expected === category && row.predicted === category
      ).length;
      const fp = rows.filter(
        (row) => row.expected !== category && row.predicted === category
      ).length;
      const fn = rows.filter(
        (row) => row.expected === category && row.predicted !== category
      ).length;
      return [
        category,
        {
          tp,
          fp,
          fn,
          support: tp + fn,
          precision: tp + fp ? tp / (tp + fp) : null,
          recall: tp + fn ? tp / (tp + fn) : null,
        },
      ];
    })
  ) as Record<
    FailureCategory,
    {
      tp: number;
      fp: number;
      fn: number;
      support: number;
      precision: number | null;
      recall: number | null;
    }
  >;
}
