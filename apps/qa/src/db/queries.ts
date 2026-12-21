import {
  publicRunUsage,
  batchUsageSchema,
  type BatchUsage,
  runUsageSchema,
  type RunUsage,
  type FinishRun,
  type CreateRun,
} from "@corvo/qa-engine";
import { findingSchema, type Finding, type Verdict } from "@corvo/qa-engine/protocol";
import { QaDatabase, publicId } from "./database";
import type { ResourceReference } from "./resources";

export interface StoredRun {
  run: CreateRun;
  eventIndex: { bytes: number; count: number; lastSeq: number; lastT: number };
  result?: Pick<FinishRun, "verdict" | "finishedAt" | "reason" | "usage" | "errorReason"> & {
    costStatus: "recorded" | "unavailable";
  };
}
export interface RunFilter {
  limit?: number;
  flow?: string;
  verdict?: Verdict;
  before?: { startedAt: number; id: string };
}
export interface RunQueries {
  getRun(id: string): Promise<StoredRun | undefined>;
  listRuns(filter?: RunFilter): Promise<StoredRun[]>;
}
export interface ResourceQueries {
  listResources(): Promise<Pick<ResourceReference, "id" | "kind">[]>;
}
export interface RunRow {
  cost_usd: number;
  usage?: RunUsage | null;
  error_reason?: "budget" | null;
  id: string;
  flow: string;
  started_at: number;
  metadata: CreateRun["metadata"] | null;
  event_count: number;
  event_bytes: string;
  last_seq: string;
  last_t: number;
  verdict: Verdict | null;
  finished_at: number | null;
  reason: string | null;
  writer_lease_id: string | null;
}
export function toStoredRun(row: RunRow): StoredRun {
  return {
    run: {
      id: row.id,
      flow: row.flow,
      startedAt: row.started_at,
      ...(row.metadata ? { metadata: row.metadata } : {}),
    },
    eventIndex: {
      bytes: Number(row.event_bytes),
      count: row.event_count,
      lastSeq: Number(row.last_seq),
      lastT: row.last_t,
    },
    ...(row.verdict
      ? {
          result: {
            verdict: row.verdict,
            // A default zero is unknown without usage; legacy nonzero totals are recorded costs.
            costStatus:
              !row.usage?.costUnknown && (row.usage?.costUsd !== undefined || row.cost_usd !== 0)
                ? "recorded"
                : "unavailable",
            ...(row.usage && { usage: runUsageSchema.parse(row.usage) }),
            ...(row.error_reason && { errorReason: row.error_reason }),
            finishedAt: row.finished_at!,
            ...(row.reason !== null ? { reason: row.reason } : {}),
          },
        }
      : {}),
  };
}
export class PgQueries implements RunQueries, ResourceQueries {
  constructor(
    private readonly db: QaDatabase,
    private readonly project: string
  ) {
    publicId.parse(project);
  }
  async getRun(id: string) {
    publicId.parse(id);
    const { rows } = await this.db.pool.query<RunRow>(
      "SELECT * FROM qa.runs WHERE project_id=$1 AND id=$2",
      [this.project, id]
    );
    return rows[0] ? toStoredRun(rows[0]) : undefined;
  }
  async reportAttempts(id: string, batch: boolean) {
    publicId.parse(id);
    // Read the whole candidate set from one PostgreSQL snapshot. Older rows may
    // have a batch ID only in metadata, or have no batch at all.
    const { rows } = await this.db.pool.query<
      RunRow & { batch_id: string | null; findings: Finding[]; quarantined: number | null }
    >(
      `SELECT r.*, COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'actor', f.actor, 'step', f.step, 'category', f.category, 'severity', f.severity,
        'description', f.description, 'eventSeqs', f.event_seqs, 'shots', f.shots
      )) || f.details ORDER BY f.ordinal) FROM qa.findings f
      WHERE f.project_id=r.project_id AND f.run_id=r.id), '[]'::jsonb) AS findings, fr.quarantined
      FROM qa.runs r LEFT JOIN qa.flow_results fr ON fr.project_id=r.project_id AND fr.execution_id=r.id
      WHERE r.project_id=$1 AND
        (($3::boolean AND (r.batch_id=$2 OR r.metadata->>'batchId'=$2 OR r.metadata->'resultTrace'->>'batchId'=$2))
        OR (NOT $3::boolean AND r.flow=(SELECT flow FROM qa.runs WHERE project_id=$1 AND id=$2)))`,
      [this.project, id, batch]
    );
    return rows.map((row) => ({
      ...toStoredRun(row),
      batchId: row.batch_id,
      findings: row.findings.map((finding) => findingSchema.parse(finding)),
      ...(row.quarantined !== null && { quarantined: row.quarantined === 1 }),
    }));
  }
  async listRuns(filter: RunFilter = {}) {
    const limit = filter.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 0 || limit > 1000)
      throw new Error("Run limit must be an integer between 0 and 1000");
    const { rows } = await this.db.pool.query<RunRow>(
      `SELECT * FROM qa.runs WHERE project_id=$1 AND ($2::text IS NULL OR flow=$2)
      AND ($3::text IS NULL OR verdict=$3) AND ($4::double precision IS NULL OR started_at<$4 OR (started_at=$4 AND id COLLATE "C">$5 COLLATE "C"))
      ORDER BY started_at DESC,id COLLATE "C" ASC LIMIT $6`,
      [
        this.project,
        filter.flow,
        filter.verdict,
        filter.before?.startedAt,
        filter.before?.id,
        limit,
      ]
    );
    return rows.map(toStoredRun);
  }
  async recentUsage(flow: string): Promise<RunUsage[]> {
    const { rows } = await this.db.pool.query<{ usage: unknown }>(
      `SELECT usage FROM qa.runs WHERE project_id=$1 AND flow=$2 AND verdict IS NOT NULL AND usage IS NOT NULL AND error_reason IS DISTINCT FROM 'budget'
       ORDER BY started_at DESC,id COLLATE "C" ASC LIMIT 5`,
      [this.project, flow]
    );
    return rows.map((row) => publicRunUsage(runUsageSchema.parse(row.usage)));
  }
  async batchUsage(batchId: string): Promise<BatchUsage> {
    publicId.parse(batchId);
    const { rows } = await this.db.pool.query<{ usage: unknown }>(
      `SELECT jsonb_strip_nulls(jsonb_build_object(
        'inputTokens',COALESCE(sum((usage->>'inputTokens')::numeric),0),
        'outputTokens',COALESCE(sum((usage->>'outputTokens')::numeric),0),
        'cacheReadTokens',sum((usage->>'cacheReadTokens')::numeric),
        'cacheWriteTokens',sum((usage->>'cacheWriteTokens')::numeric),
        'costUsd',sum(cost_usd) FILTER (WHERE usage ? 'costUsd' OR cost_usd<>0),
        'costUnknown',CASE WHEN bool_or(usage->>'costUnknown'='true') THEN true END,
        'costUnavailableRuns',count(*) FILTER (WHERE usage->>'costUnknown'='true' OR (NOT COALESCE(usage ? 'costUsd',false) AND cost_usd=0)),
        'actions',COALESCE(sum((usage->>'actions')::numeric),0),
        'minutes',COALESCE(sum((usage->>'minutes')::double precision),0),
        'e2bMinutes',sum((usage->>'e2bMinutes')::double precision))) AS usage
       FROM qa.runs WHERE project_id=$1 AND batch_id=$2`,
      [this.project, batchId]
    );
    return publicRunUsage(batchUsageSchema.parse(rows[0]!.usage));
  }
  async listResources() {
    const { rows } = await this.db.pool.query<Pick<ResourceReference, "id" | "kind">>(
      "SELECT id,kind FROM qa.lease_resources WHERE project_id=$1 ORDER BY kind,id",
      [this.project]
    );
    return rows;
  }
  async listSteps(runId: string) {
    publicId.parse(runId);
    const { rows } = await this.db.pool.query<{
      actor: string;
      step: string;
      seq: string;
      status: string;
      started_at: number;
      finished_at: number | null;
    }>(
      `SELECT actor,step,seq,status,started_at,finished_at FROM qa.step_runs WHERE project_id=$1 AND run_id=$2 ORDER BY seq`,
      [this.project, runId]
    );
    return rows.map((r) => ({
      actor: r.actor,
      step: r.step,
      seq: Number(r.seq),
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    }));
  }
}
