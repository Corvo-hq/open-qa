import { ClassificationRegistryError, type ProjectClassificationRegistry } from "@corvo/qa-engine";
import {
  classificationLabelSchema,
  classificationSchema,
  type Classification,
  type ClassificationCorrection,
  type TaxonomyIdentity,
} from "@corvo/qa-engine/protocol";

function requireCurrentTaxonomy(scope: ProjectClassificationRegistry, identity?: TaxonomyIdentity) {
  if (
    identity &&
    (identity.project !== scope.project || identity.version !== scope.current.version)
  )
    throw new ClassificationRegistryError(
      "Classification taxonomy does not match the active project and version"
    );
  return { project: scope.project, version: scope.current.version };
}

/** Validate a new effective classification and attach identity for callers using the older input shape. */
export function validateClassificationWrite(
  scope: ProjectClassificationRegistry,
  value: Classification
) {
  const parsed = classificationSchema.parse(value);
  const taxonomy = requireCurrentTaxonomy(scope, parsed.taxonomy);
  const category =
    parsed.category === null ? undefined : scope.requireCategory(parsed.category, taxonomy);
  if (parsed.source === "human")
    throw new ClassificationRegistryError("Human classifications require an audit label");
  const classifierVersion =
    parsed.classifierVersion ?? parsed.rawPrediction?.modelVersion ?? "unrecorded";
  const rawPrediction =
    parsed.rawPrediction ??
    (parsed.source === "model"
      ? {
          category: parsed.category,
          confidence: parsed.confidence,
          reason: parsed.reason,
          origin: parsed.origin,
          cause: parsed.cause,
          modelVersion: classifierVersion,
        }
      : undefined);
  return classificationSchema.parse({
    ...parsed,
    taxonomy,
    origin: parsed.origin ?? category?.origin ?? "unknown",
    cause: parsed.cause ?? "unknown",
    flakiness: parsed.flakiness ?? "unknown",
    needsReview: parsed.category === null || (parsed.needsReview ?? false),
    classifierVersion,
    ...(rawPrediction && { rawPrediction }),
  });
}

export function classificationCorrection(
  scope: ProjectClassificationRegistry,
  input: ClassificationCorrection,
  predicted: Classification | null
) {
  const category = scope.requireCategory(input.category, input.taxonomy);
  const taxonomy = requireCurrentTaxonomy(scope);
  const label = classificationLabelSchema.parse({
    ...input,
    taxonomy,
    modifiedAt: Date.now(),
    predicted,
  });
  const classification: Classification = {
    category: category.id,
    taxonomy,
    reason: label.reason,
    confidence: 1,
    source: "human",
    origin: label.origin ?? category.origin ?? "unknown",
    cause: label.cause ?? "unknown",
    flakiness: label.flakiness ?? predicted?.flakiness ?? "unknown",
    needsReview: false,
  };
  return { label, classification };
}
