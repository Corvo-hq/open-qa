import { z } from "zod";
import { acceptanceCriterionSchema } from "./acceptance";
import { idSchema, jsonObjectSchema } from "./common";

// Stage captures carry optional mask provenance. Keep them out of persisted calibration JSON.
export const MAX_ASSESSMENT_IMAGES = 16;
export const MAX_ASSESSMENT_IMAGE_BYTES = 128 * 1024;
export const evidenceImageSchema = z.strictObject({
  data: z.string().max(Math.ceil(MAX_ASSESSMENT_IMAGE_BYTES / 3) * 4),
  mimeType: z.literal("image/jpeg"),
  width: z.number().int().positive().max(1280),
  height: z.number().int().positive().max(1280),
});
export const evidenceScreenshotSchema = z.strictObject({
  view: idSchema,
  shot: idSchema.max(1024).optional(),
  shotMasked: z.boolean().optional(),
  phase: z.enum(["before", "after"]),
  image: evidenceImageSchema.optional(),
  omitted: z.string().max(1024).optional(),
});
export const evidenceViewSchema = z.strictObject({
  view: idSchema,
  text: z.string().max(16000).optional(),
  snapshot: z.string().max(16000).optional(),
  shot: idSchema.max(1024).optional(),
  shotMasked: z.boolean().optional(),
  truncated: z.boolean(),
  unavailable: z.boolean(),
});
export const captureEvidenceRequestSchema = z.strictObject({
  actor: idSchema,
  step: idSchema,
  screenshots: z.boolean().optional(),
  phase: z.enum(["before", "after"]).optional(),
});
export const captureEvidenceResponseSchema = z.strictObject({
  views: z.array(evidenceViewSchema).max(8),
  screenshots: z.array(evidenceScreenshotSchema).max(8).optional(),
});
export const MAX_STEP_EVIDENCE_EVENTS = 256;
const evidenceEventKindSchema = z.enum([
  "action",
  "expect_result",
  "console",
  "page_error",
  "page_crash",
  "network",
]);
export const evidenceBundleSchema = z.strictObject({
  schemaVersion: z.literal(1),
  actor: idSchema,
  step: idSchema,
  method: z.enum(["agent", "replay"]),
  events: z.array(jsonObjectSchema).max(MAX_STEP_EVIDENCE_EVENTS),
  omittedEvents: z.partialRecord(evidenceEventKindSchema, z.number().int().positive()).optional(),
  views: z.array(evidenceViewSchema).max(8),
  screenshots: z.array(evidenceScreenshotSchema).max(16).optional(),
  incomplete: z.boolean(),
  acceptance: z.array(acceptanceCriterionSchema.pick({ id: true, text: true })).optional(),
});
export type EvidenceBundle = z.infer<typeof evidenceBundleSchema>;
export type CaptureEvidenceRequest = z.infer<typeof captureEvidenceRequestSchema>;
export type CaptureEvidenceResponse = z.infer<typeof captureEvidenceResponseSchema>;

export const artifactScanSchema = z.object({
  findingsSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  status: z.enum(["passed", "secret-leak"]),
  files: z.record(z.string(), z.string()),
  findings: z.array(
    z.object({ file: z.string(), reason: z.enum(["known-secret", "unscannable"]) })
  ),
});
export type ArtifactScan = z.infer<typeof artifactScanSchema>;
