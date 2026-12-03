import { z } from "zod";
import { projectIdSchema } from "../execution-snapshot";

/** @deprecated Use the active registry categories. These IDs describe the neutral preset. */
export const FAILURE_CATEGORIES = ["product-bug", "test-case", "env", "flaky", "agent"] as const;
/** Historical category IDs are read as recorded. Active membership is enforced by the registry. */
export const failureCategorySchema = z.string();
export type FailureCategory = z.infer<typeof failureCategorySchema>;
export const classificationIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,69}$/);
export const taxonomyIdentitySchema = z.strictObject({
  project: projectIdSchema,
  version: classificationIdSchema,
});
export type TaxonomyIdentity = z.infer<typeof taxonomyIdentitySchema>;
export const classificationOriginSchema = z.enum([
  "product",
  "harness",
  "judge",
  "infra",
  "unknown",
]);
export const classificationFlakinessSchema = z.enum(["observed", "unknown"]);
const axes = {
  origin: classificationOriginSchema.optional(),
  cause: z.string().trim().min(1).max(2000).optional(),
  flakiness: classificationFlakinessSchema.optional(),
};
export const classificationPredictionSchema = z.strictObject({
  category: failureCategorySchema.nullable(),
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().min(1).max(8000),
  origin: axes.origin,
  cause: axes.cause,
});
const classifierVersionSchema = z.string().min(1).max(200);
export const rawClassificationPredictionSchema = classificationPredictionSchema.extend({
  modelVersion: classifierVersionSchema.optional(),
});
export const classificationSchema = classificationPredictionSchema.extend({
  source: z.enum(["rule", "model", "fallback", "human"]),
  taxonomy: taxonomyIdentitySchema.optional(),
  flakiness: axes.flakiness,
  needsReview: z.boolean().optional(),
  classifierVersion: classifierVersionSchema.optional(),
  rawPrediction: rawClassificationPredictionSchema.optional(),
});
export type Classification = z.infer<typeof classificationSchema>;
export const classificationPatchSchema = z.strictObject({
  category: classificationIdSchema,
  reason: z.string().trim().min(1).max(2000),
  taxonomy: taxonomyIdentitySchema.optional(),
  ...axes,
});
export type ClassificationPatch = z.infer<typeof classificationPatchSchema>;
export type ClassificationCorrection = ClassificationPatch & { modifiedBy: string };
export const classificationLabelSchema = classificationPatchSchema.extend({
  category: failureCategorySchema,
  modifiedBy: z.string().min(1).max(512),
  modifiedAt: z.number().int().nonnegative(),
  predicted: classificationSchema.nullable(),
});
export const classificationRecordSchema = z.strictObject({
  classification: classificationSchema.nullable(),
  labels: z.array(classificationLabelSchema),
});
export type ClassificationRecord = z.infer<typeof classificationRecordSchema>;
export type ClassificationLabel = z.infer<typeof classificationLabelSchema>;

export function readClassification(value: unknown): Classification | null {
  const parsed = classificationSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
