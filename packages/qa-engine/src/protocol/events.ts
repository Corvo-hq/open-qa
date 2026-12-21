import { z } from "zod";
import {
  actionTargetSchema,
  conditionSchema,
  expectResultSchema,
  idSchema,
  jsonObjectSchema,
  judgeResultSchema,
  millisecondsSchema,
  runPhaseSchema,
  tokenUsageSchema,
  verdictSchema,
} from "./common";

import { browserCloseReasonSchema, browserIsolationSchema } from "./web";
import { reviewerResultSchema } from "./reviewer";

const context = {
  seq: z.number().int().positive(),
  t: millisecondsSchema,
  actor: idSchema.optional(),
  view: idSchema.optional(),
  step: idSchema.optional(),
  by: z.enum(["agent", "program", "replay", "hook", "conductor", "system"]),
};
/**
 * The stage's clock on the run's: run time = stage time + `offset`, wrong by `error` at most.
 * Recordings and the stage's own event log are in stage time; the run log is in run time. When
 * `unavailable`, nobody knows the offset: the stage did not answer in time, or too slowly to tell,
 * or the run is still `measuring` it.
 */
export const stageClockSchema = z.union([
  z.strictObject({ offset: z.number().finite(), error: millisecondsSchema }),
  z.strictObject({ unavailable: z.enum(["measuring", "unanswered", "imprecise"]) }),
]);
export type StageClock = z.infer<typeof stageClockSchema>;
const recording = { view: idSchema, format: z.literal("rrweb"), index: idSchema };

/** Why a wait for resources ended without a lease. */
export const leaseFailureSchema = z.enum(["timeout", "budget", "canceled", "error"]);
export type LeaseFailure = z.infer<typeof leaseFailureSchema>;

export const runEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...context,
    kind: z.literal("reviewer_result"),
    result: reviewerResultSchema,
    originalVerdict: verdictSchema,
    verdict: verdictSchema,
    failureType: z.literal("agent").optional(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("heal_result"),
    runtime: idSchema.optional(),
    model: idSchema.optional(),
    modelAccess: z.enum(["login", "env"]).optional(),
    actor: idSchema,
    step: idSchema,
    sourceVersion: z.number().int().positive(),
    version: z.number().int().positive().optional(),
    cacheId: z
      .string()
      .regex(/^[a-f0-9]{64}:[1-9][0-9]*$/)
      .optional(),
    mode: z.enum(["auto", "review"]),
    outcome: z.enum(["passed", "failed"]),
    cache: z.enum(["saved", "pending", "unavailable"]),
    beforeShot: idSchema.optional(),
    shot: idSchema.optional(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("armed"),
    barrier: idSchema,
    actor: idSchema,
    step: idSchema,
    tool: idSchema,
  }),
  z.strictObject({
    ...context,
    kind: z.literal("together_fired"),
    barrier: idSchema,
    actions: z.array(
      z.strictObject({
        actor: idSchema,
        step: idSchema,
        tool: idSchema,
        /** In stage time: the actions of one barrier compare only with each other. */
        startedAt: millisecondsSchema.optional(),
        ok: z.boolean(),
      })
    ),
    maxSkewMs: millisecondsSchema,
  }),
  z.strictObject({
    ...context,
    kind: z.literal("together_warning"),
    barrier: idSchema,
    maxSkewMs: millisecondsSchema,
    message: z.string(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("cache_warning"),
    message: z.string(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("run_phase"),
    phase: runPhaseSchema,
    runtime: idSchema.optional(),
    modelAccess: z.enum(["login", "env"]).optional(),
    agentAt: z.enum(["host", "stage"]).optional(),
    marker: idSchema.optional(),
    /** Once per recorded run, on the first phase after the measurement ended. */
    stageClock: stageClockSchema.optional(),
  }),
  // The run starts waiting for resources: names and counts only, never a resource value.
  // The wait ends with lease_acquired or lease_failed; older logs have no request.
  z.strictObject({
    ...context,
    kind: z.literal("lease_requested"),
    resources: z
      .array(
        z.strictObject({
          actor: idSchema,
          kind: idSchema,
          count: z.number().int().positive(),
          /** Named (`kind: "named"`) leases only: the exclusive resource asked for. */
          resource: idSchema.optional(),
          /** The actor's first step, which cannot start until the lease is granted. */
          step: idSchema.optional(),
        })
      )
      .min(1),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("lease_failed"),
    reason: leaseFailureSchema,
  }),
  z.strictObject({
    ...context,
    kind: z.literal("lease_acquired"),
    leaseId: idSchema,
    expiresAt: millisecondsSchema.optional(),
    resources: z.array(z.strictObject({ actor: idSchema, kind: idSchema, resource: idSchema })),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("view_opened"),
    isolation: browserIsolationSchema.optional(),
    actor: idSchema,
    view: idSchema,
    type: z.enum(["page", "rendered"]),
    url: z.url(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("view_closed"),
    view: idSchema,
    reason: browserCloseReasonSchema.optional(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("step_phase"),
    actor: idSchema,
    step: idSchema,
    phase: z.enum(["replaying", "agent", "healing", "checking"]),
  }),
  z.strictObject({ ...context, kind: z.literal("step_started"), actor: idSchema, step: idSchema }),
  z.strictObject({
    ...context,
    kind: z.literal("action"),
    tool: idSchema,
    args: jsonObjectSchema,
    data: jsonObjectSchema.optional(),
    ok: z.boolean(),
    ms: millisecondsSchema,
    changed: z.boolean().optional(),
    beforeShot: idSchema.optional(),
    shot: idSchema.optional(),
    target: actionTargetSchema.optional(),
    error: z.string().optional(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("web_evidence"),
    path: idSchema,
  }),
  z.strictObject({
    ...context,
    kind: z.literal("expect_result"),
    condition: conditionSchema,
    result: expectResultSchema,
  }),
  z.strictObject({
    ...context,
    kind: z.literal("judge_result"),
    condition: idSchema,
    result: judgeResultSchema,
  }),
  z.strictObject({ ...context, kind: z.literal("agent_text"), text: z.string() }),
  z.strictObject({
    ...context,
    kind: z.literal("usage"),
    ...tokenUsageSchema.shape,
    source: z.enum(["main", "heal", "judge", "reviewer"]).optional(),
    billing: z.enum(["subscription", "metered"]).optional(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("step_finished"),
    step: idSchema,
    status: z.enum(["passed", "failed"]),
    reason: z.string().optional(),
  }),
  // Every unfinished lane waits for another, so none can continue: the conductor's wait graph.
  z.strictObject({
    ...context,
    kind: z.literal("deadlock"),
    lanes: z
      .array(
        z.strictObject({
          actor: idSchema,
          step: idSchema.optional(),
          waitsFor: z.array(z.string()),
        })
      )
      .min(1),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("run_finished"),
    verdict: verdictSchema,
    reason: z.string().optional(),
  }),
  z.strictObject({ ...context, kind: z.literal("record_started"), ...recording }),
  z.strictObject({ ...context, kind: z.literal("record_stopped"), ...recording }),
  z.strictObject({
    ...context,
    kind: z.literal("console"),
    view: idSchema,
    // https://playwright.dev/docs/api/class-consolemessage#console-message-type
    level: z.enum([
      "log",
      "debug",
      "info",
      "error",
      "warning",
      "dir",
      "dirxml",
      "table",
      "trace",
      "clear",
      "startGroup",
      "startGroupCollapsed",
      "endGroup",
      "assert",
      "profile",
      "profileEnd",
      "count",
      "time",
      "timeEnd",
    ]),
    text: z.string(),
  }),
  z.strictObject({
    ...context,
    kind: z.literal("page_error"),
    view: idSchema,
    message: z.string(),
  }),
  z.strictObject({ ...context, kind: z.literal("page_crash"), view: idSchema }),
  z.strictObject({
    ...context,
    kind: z.literal("network"),
    view: idSchema,
    url: z.url(),
    method: idSchema,
    status: z.number().int().min(100).max(599).optional(),
    ms: millisecondsSchema,
    error: z.string().optional(),
  }),
]);
export type RunEvent = z.infer<typeof runEventSchema>;
export type EventBy = RunEvent["by"];

const eventKinds = new Set<string>(runEventSchema.options.map((schema) => schema.shape.kind.value));
const eventFields = new Set(runEventSchema.options.flatMap((schema) => Object.keys(schema.shape)));

/**
 * What a run log says about the stage's clock. Null when it says nothing: the run recorded no
 * page, or the log predates the measurement and mixes run time with stage time. A run that tried
 * and failed, or has not finished, says `unavailable` instead, and must not be read like an old
 * log. The last word counts: a run says `measuring` before it says what it found.
 */
export function readStageClock(events: readonly RunEvent[]): StageClock | null {
  let clock: StageClock | null = null;
  for (const event of events)
    if (event.kind === "run_phase" && event.stageClock) clock = event.stageClock;
  return clock;
}

export function parseRunEvent(value: unknown, component: "Run log" | "Stage event"): RunEvent {
  const parsed = runEventSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const kind = value && typeof value === "object" && "kind" in value ? value.kind : undefined;
  const label = typeof kind === "string" && eventKinds.has(kind) ? ` (${kind})` : "";
  const field = parsed.error.issues[0]?.path[0];
  // Only schema-owned names may enter diagnostics; payloads and arbitrary JSON keys may be secrets.
  const name = typeof field === "string" && eventFields.has(field) ? field : "event";
  throw new Error(`${component}${label}: invalid field ${name}`);
}
