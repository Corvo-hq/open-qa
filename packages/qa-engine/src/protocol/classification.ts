import { z } from "zod";

export const FAILURE_CATEGORIES = ["product-bug", "test-case", "env", "flaky", "agent"] as const;
export const failureCategorySchema = z.enum(FAILURE_CATEGORIES);
export type FailureCategory = z.infer<typeof failureCategorySchema>;
export const classificationSchema = z.strictObject({
  category: failureCategorySchema,
  confidence: z.number().min(0).max(1),
  reason: z.string().trim().min(1).max(8000),
  source: z.enum(["rule", "model", "fallback", "human"]),
});
export type Classification = z.infer<typeof classificationSchema>;
export const classificationPatchSchema = z.strictObject({
  category: failureCategorySchema,
  reason: z.string().trim().min(1).max(2000),
});
export const classificationLabelSchema = classificationPatchSchema.extend({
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
