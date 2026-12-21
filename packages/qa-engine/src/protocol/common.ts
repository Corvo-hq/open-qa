import { z } from "zod";

export const secretReferencePattern = /\{\{secrets\.([^{}]+)\}\}/g;

export const idSchema = z.string().min(1);
export const millisecondsSchema = z.number().finite().nonnegative();
export const sequenceSchema = z.number().int().nonnegative();
export const jsonObjectSchema = z.record(z.string(), z.json());
export type JsonObject = z.infer<typeof jsonObjectSchema>;

export const dimensionsSchema = z.strictObject({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export const verdictSchema = z.enum(["passed", "failed", "error", "inconclusive", "canceled"]);
export type Verdict = z.infer<typeof verdictSchema>;
export const runPhaseSchema = z.enum([
  "queued",
  "provisioning",
  "leasing",
  "setup",
  "running",
  "judging",
  "cleanup",
  "finished",
]);
export type RunPhase = z.infer<typeof runPhaseSchema>;

export const usageModelSchema = z.strictObject({
  provider: z.string().max(200).nullable(),
  model: z.string().max(200).nullable(),
  deployment: z.string().max(200).optional(),
  promptVersion: z.string().max(200).optional(),
  promptHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  parameters: jsonObjectSchema.optional(),
  seed: z.union([z.number().int(), z.enum(["unsupported", "unknown"])]),
  billingVersion: z.string().max(200).nullable(),
});
export type UsageModel = z.infer<typeof usageModelSchema>;
export const tokenUsageSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().finite().nonnegative().optional(),
  /** At least one metered message could not be priced; costUsd may be a partial subtotal. */
  costUnknown: z.literal(true).optional(),
});
export const usageSchema = tokenUsageSchema.extend({
  model: usageModelSchema.optional(),
  billingMode: z.enum(["subscription", "metered"]).optional(),
  costUnknownReason: z
    .enum(["unpriced", "usage-unavailable", "subscription", "billing-unrecorded"])
    .optional(),
});
export type Usage = z.infer<typeof usageSchema>;

export const runUsageSchema = tokenUsageSchema.extend({
  actions: z.number().int().nonnegative(),
  minutes: z.number().finite().nonnegative(),
  /** Optional E2B adapter measurement; generic consumers report actions and minutes. */
  e2bMinutes: z.number().finite().nonnegative().optional(),
});
export type RunUsage = z.infer<typeof runUsageSchema>;
export const batchUsageSchema = runUsageSchema.extend({
  /** Attempts with missing or incomplete prices; their cost is not zero. */
  costUnavailableRuns: z.number().int().nonnegative().optional(),
});
export type BatchUsage = z.infer<typeof batchUsageSchema>;

export const modelAccessSchema = z
  .discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("inherit-login") }),
    z.strictObject({ mode: z.literal("env"), env: z.record(idSchema, z.string()) }),
  ])
  .default({ mode: "inherit-login" });
export type ModelAccess = z.infer<typeof modelAccessSchema>;
export const DEFAULT_MODEL_ACCESS: ModelAccess = Object.freeze({ mode: "inherit-login" });

export const toolResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    data: jsonObjectSchema,
    ms: millisecondsSchema,
    changed: z.boolean().optional(),
    shot: idSchema.optional(),
    shotMasked: z.boolean().optional(),
    imageMasked: z.boolean().optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({ code: idSchema, message: z.string() }),
    ms: millisecondsSchema,
    shot: idSchema.optional(),
    shotMasked: z.boolean().optional(),
    imageMasked: z.boolean().optional(),
  }),
]);
export type ToolResult = z.infer<typeof toolResultSchema>;

// Pixel coordinates are in the observation image; viewport/image preserve the replay mapping.
export const actionTargetSchema = z.discriminatedUnion("layer", [
  z.strictObject({
    layer: z.literal("semantic"),
    crop: idSchema.max(1024).optional(),
    cropMasked: z.boolean().optional(),
    ref: idSchema.optional(),
    role: z.string().optional(),
    name: z.string().optional(),
    label: z.string().optional(),
    point: z
      .strictObject({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
      .optional(),
    viewport: dimensionsSchema.optional(),
  }),
  z.strictObject({
    layer: z.literal("pixel"),
    x: z.number().finite().nonnegative(),
    y: z.number().finite().nonnegative(),
    viewport: dimensionsSchema,
    image: dimensionsSchema,
    scale: z
      .strictObject({ x: z.number().positive().finite(), y: z.number().positive().finite() })
      .optional(),
    point: z
      .strictObject({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() })
      .optional(),
    crop: idSchema.max(1024).optional(),
    cropMasked: z.boolean().optional(),
    end: z
      .strictObject({
        x: z.number().finite().nonnegative(),
        y: z.number().finite().nonnegative(),
        crop: idSchema.max(1024),
        cropMasked: z.boolean().optional(),
      })
      .optional(),
    path: z
      .array(
        z.strictObject({
          x: z.number().finite().nonnegative(),
          y: z.number().finite().nonnegative(),
          t: millisecondsSchema,
        })
      )
      .optional(),
  }),
]);
export type ActionTarget = z.infer<typeof actionTargetSchema>;

// Conditions remain adapter-extensible; flow validation belongs to the flow schema.
export const conditionSchema = jsonObjectSchema.and(z.object({ type: idSchema }));
export type Condition = z.infer<typeof conditionSchema>;
export const expectResultSchema = z.strictObject({
  passed: z.boolean(),
  evidence: jsonObjectSchema,
  reason: z.string().optional(),
});
export type ExpectResult = z.infer<typeof expectResultSchema>;
export const judgeResultSchema = z.strictObject({
  confidence: z.number().min(0).max(1).optional(),
  verdict: z.enum(["passed", "failed", "inconclusive"]),
  reason: z.string(),
  evidence: jsonObjectSchema,
});
export type JudgeResult = z.infer<typeof judgeResultSchema>;
