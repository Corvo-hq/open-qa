import type { PoolClient } from "pg";
import { z } from "zod";
import {
  acceptance,
  canRetire,
  isFirstRun,
  nextFlowStatus,
  type FlowLifecycleStore,
  type FlowStatus,
  type FlowStatusStore,
  type RepeatResult,
} from "@corvo/qa-engine";
import {
  verdictSchema,
  failureCategorySchema,
  classificationFlakinessSchema,
  taxonomyIdentitySchema,
} from "@corvo/qa-engine/protocol";
import { QaDatabase, publicId, assertPostgresText } from "./database";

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
  async list() {
    const { rows } = await this.db.pool.query<Row>(
      "SELECT * FROM qa.flow_statuses WHERE project_id=$1 AND status='quarantined' ORDER BY flow",
      [this.projectId]
    );
    return rows.map(projectRow);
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
    const next = nextFlowStatus(
      projectRow(row),
      input.verdict,
      input.category,
      input.revision,
      input.flakiness
    );
    const entered = row.status === "active" && next.status === "quarantined";
    const generation = row.generation + (entered ? 1 : 0);
    const owner = input.owner ?? row.owner;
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
    if (entered)
      await client.query(
        "INSERT INTO qa.quarantine_notifications(project_id,flow,generation,run_id,owner) VALUES($1,$2,$3,$4,$5)",
        [...key, generation, input.executionId, owner]
      );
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
  async release(flow: string) {
    flowKey.parse(flow);
    const { rows } = await this.db.pool.query<Row>(
      "UPDATE qa.flow_statuses SET status='active',flaky_streak=0 WHERE project_id=$1 AND flow=$2 AND status='quarantined' RETURNING *",
      [this.projectId, flow]
    );
    return rows[0] ? projectRow(rows[0]) : undefined;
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
