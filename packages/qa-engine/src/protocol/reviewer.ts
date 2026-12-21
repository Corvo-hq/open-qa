import { z } from "zod";
import { idSchema, jsonObjectSchema } from "./common";
import { evidenceBundleSchema } from "./evidence";

export const REVIEW_ITEMS = ["do", "evidence", "wait", "scope", "other"] as const;
const references = {
  eventSeqs: z.array(z.number().int().positive()).max(128),
  shots: z.array(z.string().min(1).max(1024)).max(32),
};
export const reviewCheckSchema = z.strictObject({
  item: z.enum(REVIEW_ITEMS),
  actor: idSchema,
  step: idSchema,
  status: z.enum(["pass", "fail", "unknown"]),
  reason: z.string().min(1).max(2000),
  // Absent in legacy reviews: failures remain conservatively attributed to the agent.
  failureCause: z.enum(["agent", "product-result"]).optional(),
  ...references,
});
export const reviewerFindingSchema = z.strictObject({
  actor: idSchema,
  step: idSchema,
  category: z.enum(["scope", "other"]),
  severity: z.enum(["low", "medium", "high"]),
  description: z.string().min(1).max(4000),
  reproductionSteps: z.array(z.string().trim().min(1).max(2000)).min(1).max(64).optional(),
  expected: z.string().trim().min(1).max(2000).optional(),
  ...references,
});
export const findingSchema = reviewerFindingSchema.extend({
  actor: idSchema.optional(),
  step: idSchema.optional(),
  category: z.enum([
    "scope",
    "functional",
    "usability",
    "accessibility",
    "performance",
    "content",
    "other",
  ]),
  title: z.string().trim().min(1).max(400).optional(),
  replay: z
    .strictObject({
      view: idSchema.optional(),
      from: z.number().int().nonnegative(),
      to: z.number().int().nonnegative(),
    })
    .refine(({ from, to }) => from <= to)
    .optional(),
  fingerprint: z.string().min(1).optional(),
});
export const reviewEvidenceSchema = z.strictObject({
  target: z.string().min(1).max(2048),
  steps: z
    .array(z.strictObject({ instruction: z.string(), evidence: evidenceBundleSchema }))
    .max(32),
  incomplete: z.boolean(),
});
export const reviewerResultSchema = z.strictObject({
  status: z.enum(["completed", "incomplete", "skipped"]),
  reason: z.string().min(1).max(8000),
  checks: z.array(reviewCheckSchema).max(160),
  findings: z.array(reviewerFindingSchema).max(32),
  evidence: jsonObjectSchema.optional(),
});
export type ReviewEvidence = z.infer<typeof reviewEvidenceSchema>;
export type ReviewerResult = z.infer<typeof reviewerResultSchema>;
export type Finding = z.infer<typeof findingSchema>;
