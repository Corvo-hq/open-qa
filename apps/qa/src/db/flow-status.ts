import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  acceptance,
  canRetire,
  isFirstRun,
  nextFlowStatus,
  quarantinePolicySchema,
  type FlowLifecycleStore,
  type FlowStatus,
  type FlowStatusStore,
  type RepeatResult,
  type QuarantineRelease,
  type QuarantineReleaseResult,
} from "@corvo/qa-engine";
import {
  verdictSchema,
  failureCategorySchema,
  classificationFlakinessSchema,
  taxonomyIdentitySchema,
  type JsonObject,
} from "@corvo/qa-engine/protocol";
import {
  QaDatabase,
  publicId,
  assertPostgresText,
  clockMs,
  postgresAuditContext,
} from "./database";
import { readTrialHistory } from "./trial-audit";
import { summarizeTrial, type TrialGroup } from "../trial-audit";
import { resultCaseId } from "../result-trace";

const flowKey = z
  .string()
  .min(1)
  .max(500)
  .refine((value) =>
    [...value].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)
  );

type Row = {
  flow: string;
  status: FlowStatus["status"];
  flaky_streak: number;
  generation: number;
  owner: string | null;
  latest_repeat: RepeatResult | null;
  first_run_id: string | null;
  first_run_revision: string | null;
  first_run_at: Date | null;
  accepted_at: Date | null;
  accepted_by: string | null;
  retired_at: Date | null;
};
const projectRow = (row: Row): FlowStatus => ({
  flow: row.flow,
  status: row.status,
  flakyStreak: row.flaky_streak,
  owner: row.owner,
  generation: row.generation,
  latestRepeat: row.latest_repeat,
  firstRun:
    row.first_run_id && row.first_run_at
      ? {
          runId: row.first_run_id,
          revision: row.first_run_revision,
          at: row.first_run_at.getTime(),
        }
      : null,
  acceptedAt: row.accepted_at?.getTime() ?? null,
  acceptedBy: row.accepted_by,
  retiredAt: row.retired_at?.getTime() ?? null,
});
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const actorSchema = z.string().min(1).max(200);
const quarantineEntrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  action: z.literal("quarantine-entered"),
  generation: z.number().int().positive(),
  actor: z.literal("open-qa"),
  dbUser: actorSchema.optional(),
  host: z.string().optional(),
  at: z.number(),
  expiresAt: z.number(),
  owner: z.string().nullable(),
  reason: z.string(),
  fixIssue: z.string().nullable(),
  caseId: z.string(),
  revision: z.string().nullable(),
  target: z.string().nullable(),
  evidence: z.strictObject({ attemptId: publicId }),
});
const quarantineSubject = (flow: string) => `quarantine:${flow}`;
const repeatSchema = z
  .object({
    startedAt: z.number().finite().nonnegative(),
    finishedAt: z.number().finite().nonnegative(),
    target: z.string().min(1).max(2048),
    requested: z.number().int().min(1).max(100),
    runs: z
      .array(
        z.object({
          runId: publicId,
          verdict: verdictSchema,
          category: failureCategorySchema.nullable(),
          taxonomy: taxonomyIdentitySchema.optional(),
        })
      )
      .max(100),
  })
  .refine((value) => value.finishedAt >= value.startedAt && value.runs.length <= value.requested);

export class PgFlowStatus implements FlowStatusStore, FlowLifecycleStore {
  constructor(
    private readonly db: QaDatabase,
    private readonly projectId: string
  ) {
    publicId.parse(projectId);
  }
  async get(flow: string) {
    flowKey.parse(flow);
    const { rows } = await this.db.pool.query<Row>(
      "SELECT * FROM qa.flow_statuses WHERE project_id=$1 AND flow=$2",
      [this.projectId, flow]
    );
    return rows[0] ? projectRow(rows[0]) : undefined;
  }
  async list(flows?: readonly string[], client: Pick<PoolClient, "query"> = this.db.pool) {
    const { rows } = await client.query<Row & { entry: unknown; checked_at: number }>(
      `SELECT s.*, d.document AS entry, time.checked_at
      FROM qa.flow_statuses s
      CROSS JOIN (SELECT ${clockMs} AS checked_at) time
      LEFT JOIN qa.audit_decisions d ON d.project_id=s.project_id
        AND d.subject='quarantine:' || s.flow AND d.key='entry:' || s.generation
      WHERE s.project_id=$1 AND s.status='quarantined'
        AND ($2::text[] IS NULL OR s.flow=ANY($2::text[])) ORDER BY s.flow`,
      [this.projectId, flows ?? null]
    );
    return rows.map((row): FlowStatus => {
      const entry = quarantineEntrySchema.safeParse(row.entry);
      const status = projectRow(row);
      if (entry.success) {
        const { expiresAt } = entry.data;
        status.quarantineDeadline = { expiresAt, overdue: expiresAt <= row.checked_at };
      }
      return status;
    });
  }
  record(input: Parameters<FlowStatusStore["record"]>[0]) {
    return this.db.transaction((client) => this.recordInTransaction(client, input));
  }
  async recordInTransaction(client: PoolClient, input: Parameters<FlowStatusStore["record"]>[0]) {
    flowKey.parse(input.flow);
    publicId.parse(input.executionId);
    verdictSchema.parse(input.verdict);
    failureCategorySchema.nullable().parse(input.category);
    classificationFlakinessSchema.optional().parse(input.flakiness);
    if (input.owner !== undefined) z.string().min(1).max(200).parse(input.owner);
    if (input.revision !== undefined) revisionSchema.parse(input.revision);
    assertPostgresText(input);
    const key = [this.projectId, input.flow];
    await client.query(
      "INSERT INTO qa.flow_statuses(project_id,flow,status) VALUES($1,$2,'draft') ON CONFLICT DO NOTHING",
      key
    );
    const locked = await client.query<Row>(
      "SELECT * FROM qa.flow_statuses WHERE project_id=$1 AND flow=$2 FOR UPDATE",
      key
    );
    const previous = await client.query<{ quarantined: number; flow: string }>(
      "SELECT quarantined,flow FROM qa.flow_results WHERE project_id=$1 AND execution_id=$2",
      [this.projectId, input.executionId]
    );
    if (previous.rows[0]) {
      if (previous.rows[0].flow !== input.flow)
        throw new Error("Execution already belongs to another flow");
      return { quarantined: !!previous.rows[0].quarantined, status: locked.rows[0]!.status };
    }
    const row = locked.rows[0]!;
    const policy = quarantinePolicySchema.parse(input.quarantine?.policy ?? {});
    const next = nextFlowStatus(
      projectRow(row),
      input.verdict,
      input.category,
      input.revision,
      input.flakiness,
      policy.flakyStreak
    );
    const entered = row.status === "active" && next.status === "quarantined";
    const generation = row.generation + (entered ? 1 : 0);
    const details = Object.hasOwn(policy.flows, input.flow) ? policy.flows[input.flow] : undefined;
    const owner = details?.owner ?? input.owner ?? row.owner;
    await client.query(
      "UPDATE qa.flow_statuses SET status=$3,flaky_streak=$4,generation=$5,owner=$6 WHERE project_id=$1 AND flow=$2",
      [...key, next.status, next.flakyStreak, generation, owner]
    );
    if (next.status === "review" && isFirstRun(input.verdict, input.revision))
      await client.query(
        "UPDATE qa.flow_statuses SET first_run_id=$3,first_run_revision=$4,first_run_at=clock_timestamp() WHERE project_id=$1 AND flow=$2",
        [...key, input.executionId, input.revision ?? null]
      );
    await client.query(
      "INSERT INTO qa.flow_results(project_id,execution_id,flow,quarantined) VALUES($1,$2,$3,$4)",
      [this.projectId, input.executionId, input.flow, next.status === "quarantined" ? 1 : 0]
    );
    if (entered) {
      await client.query(
        "INSERT INTO qa.quarantine_notifications(project_id,flow,generation,run_id,owner) VALUES($1,$2,$3,$4,$5)",
        [...key, generation, input.executionId, owner]
      );
      const receipt = await postgresAuditContext(client);
      const entry = quarantineEntrySchema.parse({
        schemaVersion: 1,
        action: "quarantine-entered",
        generation,
        actor: "open-qa",
        ...receipt,
        expiresAt: receipt.at + policy.expiresAfterHours * 3600000,
        owner,
        reason: details?.reason ?? `Flaky result threshold reached (${policy.flakyStreak})`,
        fixIssue: details?.fixIssue ?? null,
        caseId: input.quarantine?.caseId ?? resultCaseId(this.projectId, input.flow),
        revision: input.revision ?? null,
        target: input.quarantine?.target ?? null,
        evidence: { attemptId: input.executionId },
      });
      await this.appendDecision(client, input.flow, `entry:${generation}`, entry);
    }
    return { quarantined: next.status === "quarantined", status: next.status };
  }
  async saveRepeat(flow: string, result: RepeatResult) {
    flowKey.parse(flow);
    repeatSchema.parse(result);
    if (result.runs.some(({ taxonomy }) => taxonomy && taxonomy.project !== this.projectId))
      throw new Error("Classification project mismatch");
    assertPostgresText(result);
    await this.db.pool.query(
      `INSERT INTO qa.flow_statuses(project_id,flow,status,latest_repeat) VALUES($1,$2,'draft',$3::jsonb)
      ON CONFLICT(project_id,flow) DO UPDATE SET latest_repeat=EXCLUDED.latest_repeat
      WHERE COALESCE((qa.flow_statuses.latest_repeat->>'startedAt')::double precision,-1) <= $4`,
      [this.projectId, flow, JSON.stringify(result), result.startedAt]
    );
  }
  async quarantineHistory(flow: string) {
    flowKey.parse(flow);
    const { rows } = await this.db.pool.query<{ document: unknown }>(
      "SELECT document FROM qa.audit_decisions WHERE project_id=$1 AND subject=$2 ORDER BY (document->>'at')::double precision,key",
      [this.projectId, quarantineSubject(flow)]
    );
    return rows.map(({ document }) => document);
  }
  release(flow: string, input: QuarantineRelease) {
    return this.decideRelease(flow, input, "manual");
  }
  autoRelease(flow: string, input: Omit<QuarantineRelease, "actor" | "reason">) {
    return this.decideRelease(flow, { ...input, actor: "open-qa" }, "automatic");
  }
  private async decideRelease(
    flow: string,
    input: QuarantineRelease,
    mode: "manual" | "automatic"
  ): Promise<QuarantineReleaseResult> {
    flowKey.parse(flow);
    actorSchema.parse(input.actor);
    assertPostgresText(input);
    return this.db.transaction(async (client) => {
      const key = [this.projectId, flow];
      const { rows } = await client.query<Row>(
        "SELECT * FROM qa.flow_statuses WHERE project_id=$1 AND flow=$2 FOR UPDATE",
        key
      );
      const current = rows[0];
      const policy = quarantinePolicySchema.parse(input.policy);
      const identity = await postgresAuditContext(client);
      const { at } = identity;
      const { minimumPassedTrials, evidenceMaxAgeHours, expiresAfterHours, flakyStreak } = policy;
      const expectedGroupPolicy = {
        minimumPassedTrials,
        evidenceMaxAgeHours,
        expiresAfterHours,
        flakyStreak,
      };
      const reason = Array.from(input.reason?.trim() ?? "");
      const conditions: JsonObject = {
        requested: {
          generation: input.generation,
          caseId: input.caseId ?? null,
          revision: input.revision ?? null,
          ...(input.targetRevision !== undefined && { targetRevision: input.targetRevision }),
        },
        current: current ? { status: current.status, generation: current.generation } : null,
        entry: null,
      };
      const receipt = {
        schemaVersion: 1,
        action: "quarantine-release",
        mode,
        actor: input.actor,
        ...identity,
        reason: reason.slice(0, 500).join("") || null,
        generation: input.generation,
        evidence: { groupId: input.groupId },
        legacy: null as boolean | null,
        overdue: null as boolean | null,
        conditions,
        policy,
        groupPolicy: null as NonNullable<TrialGroup["quarantinePolicy"]> | null,
      };
      const write = (decision: string) =>
        this.appendDecision(client, flow, `release:${randomUUID()}`, { ...receipt, decision });
      const deny = async (reason: string) => {
        await write(reason);
        return { ok: false as const, reason };
      };
      if (mode === "manual" && !policy.releaseActors.includes(input.actor))
        return deny("unauthorized");
      if (reason.length > 500) return deny("invalid-reason");
      if (!input.groupId) return deny("missing-trial-group");
      const entryResult = await client.query<{ document: unknown }>(
        "SELECT document FROM qa.audit_decisions WHERE project_id=$1 AND subject=$2 AND key=$3",
        [this.projectId, quarantineSubject(flow), `entry:${input.generation}`]
      );
      const storedEntry = entryResult.rows[0];
      const parsedEntry = quarantineEntrySchema.safeParse(storedEntry?.document);
      const entry = parsedEntry.data;
      if (entry) {
        receipt.legacy = false;
        receipt.overdue = entry.expiresAt <= at;
        conditions.entry = {
          caseId: entry.caseId,
          revision: entry.revision,
          target: entry.target,
          at: entry.at,
          expiresAt: entry.expiresAt,
        };
      } else if (!storedEntry && current?.generation === input.generation) {
        receipt.legacy = true;
      }
      if (!current || current.status !== "quarantined") return deny("not-quarantined");
      if (current.generation !== input.generation) return deny("generation-mismatch");
      if (storedEntry && !entry) return deny("invalid-quarantine-entry");
      const history = await readTrialHistory(client, this.projectId, input.groupId);
      if (!history) return deny("missing-trial-group");
      const { group } = history;
      receipt.groupPolicy = group.quarantinePolicy ?? null;
      conditions.group = {
        flow: group.flow,
        generation: group.generation,
        caseId: group.caseId,
        revision: group.caseRevision,
        target: group.target,
        targetRevision: group.targetRevision,
        startedAt: group.startedAt,
        planned: group.planned,
      };
      const matches = {
        flow: group.flow === flow,
        generation: group.generation === input.generation,
        requestedCaseId: group.caseId === input.caseId,
        revision: group.caseRevision === input.revision,
        ...(entry && {
          entryCaseId: group.caseId === entry.caseId,
          target: Boolean(entry.target) && group.target === entry.target,
        }),
        ...(input.targetRevision !== undefined && {
          targetRevision: input.targetRevision === group.targetRevision,
        }),
      };
      conditions.matches = matches;
      if (!Object.values(matches).every(Boolean)) return deny("trial-conditions-mismatch");
      if (!isDeepStrictEqual(receipt.groupPolicy, expectedGroupPolicy))
        return deny("trial-policy-mismatch");
      const summary = summarizeTrial(history);
      conditions.trials = {
        finishedAt: summary.finishedAt,
        firstPassed: summary.first.passed,
        firstEligible: summary.first.n,
        finalPassed: summary.final.passed,
        finalEligible: summary.final.n,
        completed: summary.completed,
        comparable: summary.confidence.comparable,
      };
      if (
        (entry && group.startedAt < entry.at) ||
        group.startedAt > at ||
        !summary.finishedAt ||
        summary.completed !== group.planned ||
        summary.counts.canceled > 0 ||
        summary.finishedAt < group.startedAt ||
        summary.finishedAt > at ||
        summary.finishedAt < at - policy.evidenceMaxAgeHours * 3600000
      )
        return deny("trial-incomplete-or-expired");
      if (
        summary.first.passed !== summary.first.n ||
        summary.final.passed !== summary.final.n ||
        summary.final.n < minimumPassedTrials ||
        !summary.confidence.comparable
      )
        return deny("trial-policy-not-met");
      const updated = await client.query<Row>(
        "UPDATE qa.flow_statuses SET status='active',flaky_streak=0 WHERE project_id=$1 AND flow=$2 RETURNING *",
        key
      );
      await write("released");
      return { ok: true, status: projectRow(updated.rows[0]!) };
    });
  }
  private async appendDecision(client: PoolClient, flow: string, key: string, decision: unknown) {
    await client.query(
      "INSERT INTO qa.audit_decisions(project_id,subject,key,document) VALUES($1,$2,$3,$4)",
      [this.projectId, quarantineSubject(flow), key, JSON.stringify(decision)]
    );
  }
  async states(flows: readonly string[]) {
    for (const flow of flows) flowKey.parse(flow);
    const { rows } = await this.db.pool.query<Row>(
      "SELECT * FROM qa.flow_statuses WHERE project_id=$1 AND flow=ANY($2::text[])",
      [this.projectId, [...flows]]
    );
    return new Map(rows.map((row) => [row.flow, projectRow(row)]));
  }
  accept(flow: string, input: { revision: string; by: string }) {
    flowKey.parse(flow);
    revisionSchema.parse(input.revision);
    actorSchema.parse(input.by);
    assertPostgresText(input);
    return this.db.transaction(async (client) => {
      const key = [this.projectId, flow];
      const { rows } = await client.query<Row>(
        "SELECT * FROM qa.flow_statuses WHERE project_id=$1 AND flow=$2 FOR UPDATE",
        key
      );
      const decision = acceptance(rows[0] && projectRow(rows[0]), input.revision);
      if (!decision.ok) {
        if (decision.reason === "changed")
          await client.query(
            "UPDATE qa.flow_statuses SET status='draft' WHERE project_id=$1 AND flow=$2",
            key
          );
        return decision;
      }
      const updated = await client.query<Row>(
        "UPDATE qa.flow_statuses SET status='active',flaky_streak=0,accepted_at=clock_timestamp(),accepted_by=$3 WHERE project_id=$1 AND flow=$2 RETURNING *",
        [...key, input.by]
      );
      return { ok: true as const, status: projectRow(updated.rows[0]!) };
    });
  }
  retire(flow: string) {
    flowKey.parse(flow);
    return this.db.transaction(async (client) => {
      const key = [this.projectId, flow];
      const { rows } = await client.query<Row>(
        "SELECT * FROM qa.flow_statuses WHERE project_id=$1 AND flow=$2 FOR UPDATE",
        key
      );
      const status = rows[0]?.status ?? "draft";
      if (!canRetire(status)) return { ok: false as const, reason: status };
      const updated = await client.query<Row>(
        "UPDATE qa.flow_statuses SET status='retired',retired_at=clock_timestamp() WHERE project_id=$1 AND flow=$2 RETURNING *",
        key
      );
      return { ok: true as const, status: projectRow(updated.rows[0]!) };
    });
  }
  async baseline(flows: readonly string[], by: string) {
    for (const flow of flows) flowKey.parse(flow);
    actorSchema.parse(by);
    assertPostgresText({ flows, by });
    const { rows } = await this.db.pool.query<{ flow: string }>(
      `INSERT INTO qa.flow_statuses(project_id,flow,status,accepted_at,accepted_by)
      SELECT $1,flow,'active',clock_timestamp(),$3 FROM unnest($2::text[]) AS flow
      ON CONFLICT(project_id,flow) DO UPDATE
      SET status='active',accepted_at=EXCLUDED.accepted_at,accepted_by=EXCLUDED.accepted_by
      WHERE qa.flow_statuses.status='draft' RETURNING flow`,
      [this.projectId, [...new Set(flows)], by]
    );
    return rows.map((row) => row.flow).sort();
  }
}
