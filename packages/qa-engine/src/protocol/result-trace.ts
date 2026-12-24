import { z } from "zod";
import { acceptanceSnapshotSchema, coversSchema, flowTraceabilitySchema } from "./acceptance";
import { runContextSchema } from "./run-context";
import { projectIdSchema } from "../execution-snapshot";
import { millisecondsSchema, verdictSchema, type JsonObject } from "./common";
import { artifactPathSchema } from "./server";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const gitRevision = z.string().regex(/^[a-f0-9]{40,64}$/);
export const resultEvidenceSchema = z.strictObject({
  path: artifactPathSchema,
  actor: z.string().max(512).nullable(),
  view: z.string().max(512).nullable(),
  step: z.string().max(512).nullable(),
  shotMasked: z.boolean().optional(),
  eventSeq: z.number().int().positive(),
});
export type ResultEvidence = z.infer<typeof resultEvidenceSchema>;

const resultDetailsSchema = z.strictObject({
  verdict: verdictSchema,
  reason: z.string().nullable(),
  finishedAt: millisecondsSchema,
});
export const resultTraceSchema = z.strictObject({
  schemaVersion: z.literal(2),
  projectId: projectIdSchema,
  caseId: z.string().min(1),
  caseRevision: digest.nullable(),
  executionId: z.string().min(1),
  attemptId: projectIdSchema,
  attempt: z.number().int().positive(),
  started: z.boolean(),
  retryOf: projectIdSchema.nullable(),
  batchId: projectIdSchema.nullable(),
  trial: z
    .strictObject({
      groupId: z.string().min(1),
      index: z.number().int().positive(),
      count: z.number().int().positive(),
    })
    .nullable(),
  target: z.string().nullable(),
  acceptance: acceptanceSnapshotSchema.optional(),
  covers: coversSchema.optional(),
  traceability: flowTraceabilitySchema.optional(),
  context: runContextSchema.optional(),
  targetRevision: gitRevision.nullable(),
  commit: gitRevision.nullable(),
  parameters: z.strictObject({
    runtime: z.enum(["claude-code", "codex", "pi", "scripted"]).nullable(),
    modelAccess: z.enum(["login", "env", "personal", "team"]).nullable(),
    placement: z.enum(["local-host", "e2b"]).nullable(),
    agentAt: z.enum(["host", "stage"]).nullable(),
    headed: z.boolean().nullable(),
    level: z.enum(["semantic", "pixel", "hybrid"]).nullable(),
    device: z.string().nullable(),
    persona: z.string().nullable(),
    replay: z.enum(["off", "enabled"]).nullable(),
  }),
  parameterFingerprint: digest,
  environmentFingerprint: digest,
  outcome: z.enum(["blocked", "skipped", "not-run", "expected-failure"]).optional(),
  engineResult: resultDetailsSchema.optional(),
  evidence: z.array(resultEvidenceSchema).optional(),
});
// V1 had the same outer shape. Keep compatibility with pre-release V1
// traces that already carried per-image verification.
export const persistedResultTraceSchema = z.discriminatedUnion("schemaVersion", [
  resultTraceSchema.extend({ schemaVersion: z.literal(1) }),
  resultTraceSchema,
]);
export type ResultTrace = z.infer<typeof persistedResultTraceSchema>;

export function readResultTrace(input: unknown) {
  if (input === undefined) return { status: "not-recorded" } as const;
  if (
    input &&
    typeof input === "object" &&
    "schemaVersion" in input &&
    typeof input.schemaVersion === "number" &&
    Number.isInteger(input.schemaVersion) &&
    input.schemaVersion !== 1 &&
    input.schemaVersion !== 2
  )
    return { status: "unsupported", schemaVersion: input.schemaVersion } as const;
  const parsed = persistedResultTraceSchema.safeParse(input);
  return parsed.success
    ? ({ status: "recorded", trace: parsed.data } as const)
    : ({ status: "invalid" } as const);
}

export function withResultDetails(
  metadata: JsonObject | undefined,
  details: Pick<ResultTrace, "outcome" | "evidence" | "engineResult">
): JsonObject | undefined {
  const result = readResultTrace(metadata?.resultTrace);
  if (result.status !== "recorded") return metadata;
  return { ...metadata, resultTrace: { ...result.trace, ...details, schemaVersion: 2 } };
}
