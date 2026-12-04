import { hasAgentReviewFailure } from "./reviewer";
import {
  rawClassificationPredictionSchema,
  type ReviewerResult,
  type Verdict,
  type Classification,
  type FailureCategory,
  type ClassificationRecord,
  type ClassificationCorrection,
  type Usage,
} from "./protocol";
import type { ProjectClassificationRegistry } from "./classification-registry";
import { loadClassificationRegistry } from "./load-classification-registry";

/** Only this port's adapter may inspect the source diff. Actors/reviewers stay black box. */
export interface Classifier {
  readonly version?: string;
  classify(
    context: { gitDiff: string; failure: string },
    signal?: AbortSignal,
    onUsage?: (usage: Usage) => void
  ): Promise<{
    category: FailureCategory | null;
    confidence: number;
    reason: string;
    origin?: Classification["origin"];
    cause?: string;
    modelVersion?: string;
  }>;
}
export interface ClassificationStore {
  getClassification(runId: string): Promise<ClassificationRecord | undefined>;
  saveClassification(runId: string, value: Classification): Promise<void>;
  labelClassification(
    runId: string,
    input: ClassificationCorrection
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
  signal?: AbortSignal,
  scope = loadClassificationRegistry().forProject("local"),
  onUsage?: (usage: Usage) => void
): Promise<Classification> {
  const taxonomy = { project: scope.project, version: scope.current.version };
  const flakiness = context.sameVersionRetryPassed ? "observed" : "unknown";
  const rules = scope.current.rules;
  const rule = (
    category: string | undefined,
    reason: string,
    origin: Classification["origin"],
    cause: string
  ): Classification => ({
    category: category ?? null,
    reason,
    confidence: category ? 1 : 0,
    source: "rule",
    taxonomy,
    origin,
    cause,
    flakiness,
    needsReview: !category,
    classifierVersion: "rules-v1",
  });
  if (
    context.errorReason === "budget" &&
    (context.verdict === undefined ||
      context.verdict === "error" ||
      context.verdict === "inconclusive")
  )
    return rule(rules.infrastructure, "Run budget exhausted", "infra", "budget");
  if (context.infrastructureFailure)
    return rule(
      rules.infrastructure,
      "Provisioning, lease, setup or target health failed",
      "infra",
      "setup"
    );
  if (context.sameVersionRetryPassed)
    return rule(
      rules.retry,
      "Automatic retry passed against the same target revision",
      "unknown",
      "unknown"
    );
  if (!context.reviews.length || context.reviews.some(hasAgentReviewFailure))
    return rule(
      rules.reviewer,
      "Reviewer could not confirm the instructions, evidence and wait conditions",
      context.reviews.length ? "judge" : "harness",
      "review-incomplete"
    );
  const classifierVersion = model.version ?? "unrecorded";
  const fallback = (
    reason: string,
    rawPrediction?: Classification["rawPrediction"]
  ): Classification => ({
    category: null,
    confidence: 0,
    reason,
    source: "fallback",
    taxonomy,
    origin: "unknown",
    cause: "unknown",
    flakiness,
    needsReview: true,
    classifierVersion: rawPrediction?.modelVersion ?? classifierVersion,
    ...(rawPrediction && { rawPrediction }),
  });
  if (context.gitDiff === null || !context.gitDiff.trim())
    return fallback(
      context.gitDiffUnavailableReason ?? "No verified last-passed source diff is available"
    );
  try {
    const input = { gitDiff: context.gitDiff, failure: context.failure };
    const prediction = onUsage
      ? await model.classify(input, signal, onUsage)
      : await model.classify(input, signal);
    const { modelVersion, ...result } = rawClassificationPredictionSchema.parse({
      category: prediction.category,
      confidence: prediction.confidence,
      reason: prediction.reason,
      origin: prediction.origin,
      cause: prediction.cause,
      modelVersion: prediction.modelVersion,
    });
    const rawPrediction = { ...result, modelVersion: modelVersion ?? classifierVersion };
    const category = scope.current.categories.find(
      ({ id, retired }) => id === result.category && !retired
    );
    if (!category || result.confidence < 0.8)
      return fallback(
        "Classifier needs review because evidence or confidence is insufficient",
        rawPrediction
      );
    return {
      ...result,
      source: "model",
      taxonomy,
      origin: result.origin ?? category.origin ?? "unknown",
      cause: result.cause ?? "unknown",
      flakiness,
      needsReview: false,
      classifierVersion: rawPrediction.modelVersion,
      rawPrediction,
    };
  } catch {
    signal?.throwIfAborted();
    return fallback("Classifier unavailable or returned an invalid response");
  }
}
export function classificationMetrics(
  rows: readonly { expected: FailureCategory; predicted: FailureCategory | null }[],
  scope: ProjectClassificationRegistry = loadClassificationRegistry().forProject("local")
) {
  return Object.fromEntries(
    scope.current.categories
      .filter(({ retired }) => !retired)
      .map(({ id: category }) => {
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
