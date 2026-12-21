import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { JsonObject, RunUsage } from "@corvo/qa-engine/protocol";
import type { ReplayCacheEntry } from "@corvo/qa-engine";

export const qa = pgSchema("qa");
const project = () => text("project_id").notNull();
const time = (name: string) => doublePrecision(name).notNull();
const created = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
export const batches = qa.table(
  "batches",
  {
    projectId: project(),
    id: text("id").notNull(),
    trigger: text("trigger").notNull(),
    target: text("target"),
    commit: text("commit"),
    createdBy: text("created_by"),
    createdAt: created(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.id] })]
);
// These checks describe persisted JSON only. The project registry owns membership.
const taxonomyShape = (document: ReturnType<typeof sql>, projectId: unknown) =>
  sql`NOT (${document} ? 'taxonomy') OR (
    jsonb_typeof(${document}->'taxonomy') = 'object'
    AND jsonb_typeof(${document}->'taxonomy'->'project') = 'string'
    AND ${document}->'taxonomy'->>'project' = ${projectId}
    AND jsonb_typeof(${document}->'taxonomy'->'version') = 'string'
    AND length(${document}->'taxonomy'->>'version') BETWEEN 1 AND 70
  ) IS TRUE`;
const categoryShape = (document: ReturnType<typeof sql>) =>
  sql`NOT (${document} ? 'category') OR jsonb_typeof(${document}->'category') IN ('null', 'string')`;
export type LeaseWait = {
  t: number;
  /** Null until the run records its request, which older CLIs never do. */
  resources:
    | { actor: string; kind: string; count: number; resource?: string; step?: string }[]
    | null;
};
export const runs = qa.table(
  "runs",
  {
    projectId: project(),
    id: text("id").notNull(),
    batchId: text("batch_id"),
    flow: text("flow").notNull(),
    startedAt: time("started_at"),
    metadata: jsonb("metadata").$type<JsonObject>(),
    phase: text("phase").notNull().default("queued"),
    /** What the run waits for, only while it waits; the run's `t` and safe names, no values. */
    leaseWait: jsonb("lease_wait").$type<LeaseWait>(),
    verdict: text("verdict"),
    finishedAt: doublePrecision("finished_at"),
    reason: text("reason"),
    eventCount: integer("event_count").notNull().default(0),
    lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
    lastT: time("last_t").default(0),
    eventBytes: bigint("event_bytes", { mode: "number" }).notNull().default(0),
    writerLeaseId: text("writer_lease_id"),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    usage: jsonb("usage").$type<RunUsage>(),
    errorReason: text("error_reason"),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    classification: text("classification"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id] }),
    foreignKey({
      columns: [t.projectId, t.batchId],
      foreignColumns: [batches.projectId, batches.id],
    }),
    index("runs_recent").on(t.projectId, t.startedAt.desc(), sql`${t.id} COLLATE "C"`),
    index("runs_lease_wait")
      .on(t.projectId, t.startedAt.desc())
      .where(sql`${t.leaseWait} IS NOT NULL`),
    check("run_classification", sql`length(${t.classification}) BETWEEN 1 AND 70`),
    check(
      "run_classification_metadata",
      sql`NOT (${t.metadata} ? 'failureClassification')
        OR jsonb_typeof(${t.metadata}->'failureClassification') = 'null'
        OR (jsonb_typeof(${t.metadata}->'failureClassification') = 'object'
          AND (${categoryShape(sql`(${t.metadata}->'failureClassification')`)})
          AND (NOT (${t.metadata}->'failureClassification' ? 'taxonomy') OR (
            (${taxonomyShape(sql`(${t.metadata}->'failureClassification')`, t.projectId)})
            AND (${t.metadata}->'failureClassification' ? 'category')
            AND ${t.metadata}->'failureClassification'->>'category' IS NOT DISTINCT FROM ${t.classification}
          )))`
    ),
    check(
      "run_cursor_nonnegative",
      sql`${t.lastSeq} >= 0 AND ${t.lastT} >= 0 AND ${t.eventCount} >= 0 AND ${t.eventBytes} >= 0`
    ),
  ]
);
export const resultNotifications = qa.table(
  "result_notifications",
  {
    projectId: project(),
    batchId: text("batch_id").notNull(),
    channel: text("channel").notNull(),
    kind: text("kind"),
    provider: text("provider"),
    context: jsonb("context").notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    abandonedAt: timestamp("abandoned_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.batchId, t.channel] }),
    foreignKey({
      columns: [t.projectId, t.batchId],
      foreignColumns: [batches.projectId, batches.id],
    }),
    check("result_notification_channel", sql`${t.channel} ~ '^[a-z][a-z0-9-]{0,69}$'`),
    check(
      "result_notification_route",
      sql`(${t.kind} IS NULL AND ${t.provider} IS NULL) OR (
        ${t.kind} IS NOT NULL AND ${t.provider} IS NOT NULL
        AND ${t.kind} ~ '^[a-z][a-z0-9.-]{0,63}$'
        AND ${t.provider} ~ '^[a-z][a-z0-9-]{0,63}$'
      )`
    ),
    check("result_notification_attempts", sql`${t.attempts} BETWEEN 0 AND 5`),
    index("result_notifications_pending")
      .on(t.availableAt)
      .where(sql`${t.completedAt} IS NULL AND ${t.abandonedAt} IS NULL`),
  ]
);
export const resultNotificationFlows = qa.table(
  "result_notification_flows",
  {
    projectId: project(),
    batchId: text("batch_id").notNull(),
    channel: text("channel").notNull().default("pr"),
    flow: text("flow").notNull(),
    outcome: text("outcome"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    abandonedAt: timestamp("abandoned_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.batchId, t.flow] }),
    foreignKey({
      columns: [t.projectId, t.batchId, t.channel],
      foreignColumns: [
        resultNotifications.projectId,
        resultNotifications.batchId,
        resultNotifications.channel,
      ],
    }),
    check("result_notification_flow_channel", sql`${t.channel} = 'pr'`),
    check("result_notification_flow_attempts", sql`${t.attempts} BETWEEN 0 AND 5`),
    check("result_notification_flow_outcome", sql`${t.outcome} IN ('delivered','superseded')`),
    check(
      "result_notification_flow_completion",
      sql`(${t.outcome} IS NULL) = (${t.completedAt} IS NULL)`
    ),
    index("result_notification_flow_delivered")
      .on(t.projectId, t.flow)
      .where(sql`${t.outcome} = 'delivered'`),
  ]
);
export const flowStatuses = qa.table(
  "flow_statuses",
  {
    projectId: project(),
    flow: text("flow").notNull(),
    status: text("status").notNull().default("draft"),
    flakyStreak: integer("flaky_streak").notNull().default(0),
    generation: integer("generation").notNull().default(0),
    owner: text("owner"),
    latestRepeat: jsonb("latest_repeat").$type<import("@corvo/qa-engine").RepeatResult>(),
    firstRunId: text("first_run_id"),
    firstRunRevision: text("first_run_revision"),
    firstRunAt: timestamp("first_run_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: text("accepted_by"),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.flow] }),
    check("flow_status", sql`${t.status} IN ('draft','review','active','quarantined','retired')`),
    check("flow_streak", sql`${t.flakyStreak} >= 0 AND ${t.generation} >= 0`),
  ]
);
// A final execution is recorded once, including its blocking decision at completion.
export const flowResults = qa.table(
  "flow_results",
  {
    projectId: project(),
    executionId: text("execution_id").notNull(),
    flow: text("flow").notNull(),
    quarantined: integer("quarantined").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.executionId] }),
    check("flow_result_quarantined", sql`${t.quarantined} IN (0,1)`),
  ]
);
export const quarantineNotifications = qa.table(
  "quarantine_notifications",
  {
    projectId: project(),
    flow: text("flow").notNull(),
    generation: integer("generation").notNull(),
    runId: text("run_id").notNull(),
    owner: text("owner"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    abandonedAt: timestamp("abandoned_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.flow, t.generation] }),
    check("quarantine_notification_attempts", sql`${t.attempts} BETWEEN 0 AND 5`),
  ]
);
export const lanes = qa.table(
  "lanes",
  {
    projectId: project(),
    runId: text("run_id").notNull(),
    actor: text("actor").notNull(),
    status: text("status").notNull(),
    startedAt: time("started_at"),
    finishedAt: doublePrecision("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.runId, t.actor] }),
    foreignKey({ columns: [t.projectId, t.runId], foreignColumns: [runs.projectId, runs.id] }),
  ]
);
export const stepRuns = qa.table(
  "step_runs",
  {
    projectId: project(),
    runId: text("run_id").notNull(),
    actor: text("actor").notNull(),
    step: text("step").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    status: text("status").notNull(),
    startedAt: time("started_at"),
    finishedAt: doublePrecision("finished_at"),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.runId, t.seq] }),
    foreignKey({ columns: [t.projectId, t.runId], foreignColumns: [runs.projectId, runs.id] }),
  ]
);
export const eventChunks = qa.table(
  "event_chunks",
  {
    projectId: project(),
    runId: text("run_id").notNull(),
    id: text("id").notNull(),
    objectKey: text("object_key").notNull(),
    sha256: text("sha256").notNull(),
    count: integer("count").notNull(),
    bytes: integer("bytes").notNull(),
    firstSeq: bigint("first_seq", { mode: "number" }).notNull(),
    lastSeq: bigint("last_seq", { mode: "number" }).notNull(),
    firstT: time("first_t"),
    lastT: time("last_t"),
    state: text("state").notNull().default("uploading"),
    cleanedAt: timestamp("cleaned_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.runId, t.id] }),
    uniqueIndex("event_object_key").on(t.objectKey),
    foreignKey({ columns: [t.projectId, t.runId], foreignColumns: [runs.projectId, runs.id] }),
    check("chunk_state", sql`${t.state} IN ('uploading','committed','abandoned','cleaned')`),
    check(
      "chunk_range",
      sql`${t.count} > 0 AND ${t.bytes} > 0 AND ${t.firstSeq} > 0 AND ${t.lastSeq} >= ${t.firstSeq} AND ${t.lastT} >= ${t.firstT}`
    ),
  ]
);
export const events = qa.table(
  "events",
  {
    projectId: project(),
    runId: text("run_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    t: time("t"),
    kind: text("kind").notNull(),
    actor: text("actor"),
    step: text("step"),
    chunkId: text("chunk_id").notNull(),
    offset: integer("offset").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.runId, t.seq] }),
    foreignKey({
      columns: [t.projectId, t.runId, t.chunkId],
      foreignColumns: [eventChunks.projectId, eventChunks.runId, eventChunks.id],
    }),
  ]
);
export const artifacts = qa.table(
  "artifacts",
  {
    projectId: project(),
    runId: text("run_id").notNull(),
    path: text("path").notNull(),
    kind: text("kind").notNull(),
    objectKey: text("object_key").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.runId, t.path] }),
    foreignKey({ columns: [t.projectId, t.runId], foreignColumns: [runs.projectId, runs.id] }),
  ]
);
export const leaseResources = qa.table(
  "lease_resources",
  {
    projectId: project(),
    id: text("id").notNull(),
    kind: text("kind").notNull(),
    canonicalId: text("canonical_id").notNull(),
    secretRef: text("secret_ref").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id] }),
    index("resource_kinds").on(t.projectId, t.kind),
  ]
);
export const leases = qa.table(
  "leases",
  {
    projectId: project(),
    id: text("id").notNull(),
    runId: text("run_id").notNull(),
    actor: text("actor").notNull(),
    owner: text("owner").notNull(),
    epoch: bigserial("epoch", { mode: "bigint" }).notNull(),
    state: text("state").notNull().default("active"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    allocations: jsonb("allocations")
      .$type<{ actor: string; kind?: string; resource: string }[]>()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id] }),
    check("lease_state", sql`${t.state} IN ('active','quarantined','released')`),
  ]
);
export const leaseClaims = qa.table(
  "lease_claims",
  {
    projectId: project(),
    identity: text("identity").notNull(),
    leaseId: text("lease_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.identity] }),
    foreignKey({
      columns: [t.projectId, t.leaseId],
      foreignColumns: [leases.projectId, leases.id],
    }),
  ]
);
export const jobs = qa.table(
  "jobs",
  {
    projectId: project(),
    id: text("id").notNull(),
    runId: text("run_id").notNull(),
    state: text("state").notNull().default("queued"),
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    owner: text("owner"),
    epoch: bigserial("epoch", { mode: "bigint" }).notNull(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    retryOf: text("retry_of"),
    cleanedAt: timestamp("cleaned_at", { withTimezone: true }),
    verifiedRevision: text("verified_revision"),
    infrastructureFailure: integer("infrastructure_failure").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id] }),
    foreignKey({ columns: [t.projectId, t.runId], foreignColumns: [runs.projectId, runs.id] }),
    index("jobs_available").on(t.projectId, t.state, t.availableAt),
    uniqueIndex("job_run").on(t.projectId, t.runId),
    uniqueIndex("job_retry").on(t.projectId, t.retryOf),
    check("job_attempt", sql`${t.attempts} IN (0,1)`),
  ]
);
export const credentials = qa.table(
  "credentials",
  {
    projectId: project(),
    userId: text("user_id").notNull(),
    provider: text("provider").notNull(),
    secretRef: text("secret_ref").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId, t.provider] })]
);
export const serverSubmissions = qa.table(
  "server_submissions",
  {
    projectId: project(),
    principalId: text("principal_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    batchId: text("batch_id").notNull(),
    response: jsonb("response").notNull(),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.principalId, t.idempotencyKey] }),
    uniqueIndex("submission_batch").on(t.projectId, t.batchId),
    index("submission_created").on(t.projectId, t.createdAt.desc(), t.batchId),
    foreignKey({
      columns: [t.projectId, t.batchId],
      foreignColumns: [batches.projectId, batches.id],
    }),
  ]
);
export const readPublications = qa.table(
  "read_publications",
  {
    projectId: project(),
    kind: text("kind").notNull(),
    document: jsonb("document").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.kind] })]
);

export const cacheEntries = qa.table(
  "cache_entries",
  {
    projectId: project(),
    cacheKey: text("cache_key").notNull(),
    version: integer("version").notNull(),
    entry: jsonb("entry").$type<ReplayCacheEntry>().notNull(),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.cacheKey, t.version] }),
    check("cache_version_positive", sql`${t.version} > 0`),
  ]
);

export const findings = qa.table(
  "findings",
  {
    projectId: project(),
    runId: text("run_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    actor: text("actor"),
    step: text("step"),
    category: text("category").notNull(),
    severity: text("severity").notNull(),
    description: text("description").notNull(),
    eventSeqs: jsonb("event_seqs").$type<number[]>().notNull(),
    shots: jsonb("shots").$type<string[]>().notNull(),
    details: jsonb("details").notNull().default({}),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.runId, t.ordinal] }),
    foreignKey({ columns: [t.projectId, t.runId], foreignColumns: [runs.projectId, runs.id] }),
    check("finding_ordinal_positive", sql`${t.ordinal} > 0`),
    check("finding_severity", sql`${t.severity} IN ('low','medium','high')`),
    check(
      "finding_category",
      sql`${t.category} IN ('scope','functional','usability','accessibility','performance','content','other')`
    ),
  ]
);

export const classificationLabels = qa.table(
  "classification_labels",
  {
    projectId: project(),
    runId: text("run_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    category: text("category").notNull(),
    reason: text("reason").notNull(),
    modifiedBy: text("modified_by").notNull(),
    modifiedAt: time("modified_at"),
    predicted: jsonb("predicted").$type<import("@corvo/qa-engine/protocol").Classification>(),
    details: jsonb("details").$type<JsonObject>(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.runId, t.ordinal] }),
    foreignKey({ columns: [t.projectId, t.runId], foreignColumns: [runs.projectId, runs.id] }),
    check("classification_label_category", sql`length(${t.category}) BETWEEN 1 AND 70`),
    check(
      "classification_prediction_category",
      sql`jsonb_typeof(${t.predicted}) = 'null' OR (jsonb_typeof(${t.predicted}) = 'object'
        AND (${categoryShape(sql`${t.predicted}`)})
        AND (${taxonomyShape(sql`${t.predicted}`, t.projectId)}))`
    ),
    check(
      "classification_label_details",
      sql`jsonb_typeof(${t.details}) = 'object'
        AND (${taxonomyShape(sql`${t.details}`, t.projectId)})`
    ),
  ]
);

export const workerSlots = qa.table(
  "worker_slots",
  {
    id: integer("id").primaryKey(),
    projectId: text("project_id"),
    jobId: text("job_id"),
  },
  (t) => [
    check("worker_slot_range", sql`${t.id} BETWEEN 1 AND 8`),
    check("worker_slot_pair", sql`(${t.projectId} IS NULL) = (${t.jobId} IS NULL)`),
    uniqueIndex("worker_slot_job").on(t.projectId, t.jobId),
  ]
);

export const trialGroups = qa.table(
  "trial_groups",
  {
    projectId: project(),
    groupId: text("group_id").notNull(),
    flow: text("flow").notNull(),
    startedAt: time("started_at"),
    document: jsonb("document").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.groupId] }),
    index("trial_groups_flow").on(t.projectId, t.flow, t.startedAt),
  ]
);

export const trialGroupReceipts = qa.table(
  "trial_group_receipts",
  {
    projectId: project(),
    groupId: text("group_id").notNull(),
    key: text("key").notNull(),
    document: jsonb("document").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.groupId, t.key] }),
    foreignKey({
      columns: [t.projectId, t.groupId],
      foreignColumns: [trialGroups.projectId, trialGroups.groupId],
      name: "trial_group_receipts_group",
    }),
  ]
);

export const auditDecisions = qa.table(
  "audit_decisions",
  {
    projectId: project(),
    subject: text("subject").notNull(),
    key: text("key").notNull(),
    document: jsonb("document").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.subject, t.key] })]
);
