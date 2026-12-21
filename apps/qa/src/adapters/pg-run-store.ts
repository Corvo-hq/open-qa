import { classifierAuditUpdate } from "../attempt-audit";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  withExecutionObservation,
  withExecutionBrowserViews,
  type CreateRun,
  type FinishRun,
  type RunStore,
} from "@corvo/qa-engine";
import {
  findingSchema,
  jsonObjectSchema,
  millisecondsSchema,
  verdictSchema,
  runUsageSchema,
  withResultDetails,
  type RunEvent,
} from "@corvo/qa-engine/protocol";
import { QaDatabase, publicId, assertPostgresText } from "../db/database";
import { assertFence, type LeaseFence } from "../db/fencing";
import {
  encodeEvents,
  insertEventIndex,
  readChunk,
  type ChunkRow,
  type EventObjects,
} from "../db/event-chunks";
import { PgQueries, type RunRow } from "../db/queries";
import type { LeaseWait } from "../db/schema";
import { assertNewRunMetadata } from "./run-metadata";

const createSchema = z.strictObject({
  id: publicId,
  flow: z.string().min(1),
  startedAt: millisecondsSchema,
  metadata: jsonObjectSchema.optional(),
});
const outcomeSchema = z.strictObject({
  usage: runUsageSchema.optional(),
  errorReason: z.literal("budget").optional(),
  verdict: verdictSchema,
  finishedAt: millisecondsSchema,
  reason: z.string().optional(),
});

/** SQL owns the commit point; EventObjects owns immutable, checksum-verified NDJSON. */
export class PgRunStore implements RunStore {
  readonly queries: PgQueries;
  constructor(
    private readonly db: QaDatabase,
    private readonly project: string,
    private readonly objects: EventObjects,
    private readonly fence?: LeaseFence,
    private readonly jobGuard?: (client: PoolClient) => Promise<unknown>
  ) {
    publicId.parse(project);
    this.queries = new PgQueries(db, project);
  }
  async createRun(input: CreateRun): Promise<void> {
    const run = createSchema.parse(input);
    assertPostgresText(run);
    assertNewRunMetadata(run.metadata);
    try {
      await this.db.pool.query(
        `INSERT INTO qa.runs(project_id,id,flow,started_at,metadata) VALUES($1,$2,$3,$4,$5)`,
        [this.project, run.id, run.flow, run.startedAt, run.metadata]
      );
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "23505")
        throw new Error("Run already exists", { cause: error });
      throw error;
    }
  }
  getRun(id: string) {
    return this.queries.getRun(id);
  }
  recentUsage(flow: string) {
    return this.queries.recentUsage(flow);
  }
  listRuns(limit = 20) {
    return this.queries.listRuns({ limit });
  }
  appendEvents(runId: string, events: readonly RunEvent[]): Promise<void> {
    return this.appendChunk(runId, randomUUID(), events);
  }
  /** Persist batchId across retries. Different content under that ID is always rejected. */
  async appendChunk(runId: string, batchId: string, input: readonly RunEvent[]): Promise<void> {
    publicId.parse(runId);
    publicId.parse(batchId);
    const { events, data, hash } = encodeEvents(input);
    const objectKey = `events/${this.project}/${runId}/${batchId}/${hash}.ndjson`;
    const complete = await this.db.transaction(async (client) => {
      const run = await this.lockRun(client, runId);
      // Even a no-op retry requires the current owner when a run is fenced.
      await this.authorize(client, run);
      const { rows } = await client.query<ChunkRow>(
        "SELECT * FROM qa.event_chunks WHERE project_id=$1 AND run_id=$2 AND id=$3 FOR UPDATE",
        [this.project, runId, batchId]
      );
      if (rows[0]) return this.existingChunk(rows[0], hash);
      this.writable(run);
      if (!events.length) return true;
      this.checkCursor(run, events);
      await client.query(
        `INSERT INTO qa.event_chunks(project_id,run_id,id,object_key,sha256,count,bytes,first_seq,last_seq,first_t,last_t)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          this.project,
          runId,
          batchId,
          objectKey,
          hash,
          events.length,
          data.length,
          events[0]!.seq,
          events.at(-1)!.seq,
          events[0]!.t,
          events.at(-1)!.t,
        ]
      );
      return false;
    });
    if (complete) return;
    // An intent precedes every external write. Upload alone never exposes an event.
    await this.objects.putImmutable(objectKey, data);
    await this.db.transaction(async (client) => {
      const run = await this.lockRun(client, runId);
      await this.authorize(client, run);
      const { rows } = await client.query<ChunkRow>(
        "SELECT * FROM qa.event_chunks WHERE project_id=$1 AND run_id=$2 AND id=$3 FOR UPDATE",
        [this.project, runId, batchId]
      );
      if (this.existingChunk(rows[0]!, hash)) return;
      this.writable(run);
      this.checkCursor(run, events);
      await insertEventIndex(client, this.project, runId, batchId, events);
      await this.projectEvents(client, runId, events);
      await client.query(
        `UPDATE qa.event_chunks SET state='committed' WHERE project_id=$1 AND run_id=$2 AND id=$3`,
        [this.project, runId, batchId]
      );
      await client.query(
        `UPDATE qa.runs SET event_count=event_count+$3,event_bytes=event_bytes+$4,last_seq=$5,last_t=$6,heartbeat_at=clock_timestamp()
        WHERE project_id=$1 AND id=$2`,
        [this.project, runId, events.length, data.length, events.at(-1)!.seq, events.at(-1)!.t]
      );
    });
  }
  async finishRun(runId: string, input: FinishRun): Promise<void> {
    publicId.parse(runId);
    const {
      executionObservation,
      browserViews,
      findings: rawFindings = [],
      outcome: resultOutcome,
      evidence,
      attemptAudit,
      ...outcome
    } = input;
    const findings = z.array(findingSchema).parse(rawFindings);
    assertPostgresText(findings);
    const result = outcomeSchema.parse(outcome);
    assertPostgresText(result);
    await this.db.transaction(async (client) => {
      const run = await this.lockRun(client, runId);
      await this.authorize(client, run);
      this.writable(run);
      for (const [index, finding] of findings.entries()) {
        await client.query(
          `INSERT INTO qa.findings (project_id,run_id,ordinal,actor,step,category,severity,description,event_seqs,shots,details)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb)`,
          [
            this.project,
            runId,
            index + 1,
            finding.actor,
            finding.step,
            finding.category,
            finding.severity,
            finding.description,
            JSON.stringify(finding.eventSeqs),
            JSON.stringify(finding.shots),
            JSON.stringify({
              title: finding.title,
              expected: finding.expected,
              reproductionSteps: finding.reproductionSteps,
              replay: finding.replay,
              fingerprint: finding.fingerprint,
            }),
          ]
        );
      }
      const observedMetadata = executionObservation
        ? withExecutionObservation(run.metadata ?? undefined, executionObservation)
        : run.metadata;
      const metadata = withResultDetails(
        withExecutionBrowserViews(observedMetadata ?? undefined, browserViews),
        {
          engineResult: {
            verdict: result.verdict,
            reason: result.reason ?? null,
            finishedAt: result.finishedAt,
          },
          ...(resultOutcome && { outcome: resultOutcome }),
          ...(evidence && { evidence }),
        }
      );
      const updatedMetadata = attemptAudit ? { ...metadata, attemptAudit } : metadata;
      assertPostgresText(updatedMetadata);
      await client.query(
        `UPDATE qa.runs SET verdict=$3,finished_at=$4,reason=$5,metadata=$6,usage=$7,error_reason=$8,cost_usd=COALESCE(($7::jsonb->>'costUsd')::double precision,cost_usd),phase='finished',lease_wait=NULL,heartbeat_at=clock_timestamp()
        WHERE project_id=$1 AND id=$2`,
        [
          this.project,
          runId,
          result.verdict,
          result.finishedAt,
          result.reason,
          updatedMetadata,
          result.usage ? JSON.stringify(result.usage) : null,
          result.errorReason,
        ]
      );
      await client.query(
        `UPDATE qa.lanes SET status=$3,finished_at=$4 WHERE project_id=$1 AND run_id=$2 AND status='running'`,
        [
          this.project,
          runId,
          result.verdict,
          Math.max(run.last_t, result.finishedAt - run.started_at),
        ]
      );
    });
  }

  async recordClassifierUsage(
    runId: string,
    samples: Parameters<NonNullable<RunStore["recordClassifierUsage"]>>[1]
  ) {
    if (!samples.length) return;
    await this.db.transaction(async (client) => {
      const run = await this.lockRun(client, publicId.parse(runId));
      await this.authorize(client, run);
      if (!run.verdict) throw new Error("Classifier usage requires a finished attempt");
      const receipt = JSON.stringify(samples);
      const inserted = await client.query(
        "INSERT INTO qa.audit_decisions(project_id,subject,key,document) VALUES($1,$2,'classifier-usage',$3) ON CONFLICT DO NOTHING",
        [this.project, `attempt:${runId}`, receipt]
      );
      if (!inserted.rowCount) {
        const { rowCount } = await client.query(
          "SELECT 1 FROM qa.audit_decisions WHERE project_id=$1 AND subject=$2 AND key='classifier-usage' AND document=$3::jsonb",
          [this.project, `attempt:${runId}`, receipt]
        );
        if (!rowCount) throw new Error("Conflicting immutable classifier usage");
        return;
      }
      const updated = classifierAuditUpdate(
        run.metadata ?? undefined,
        run.usage ?? undefined,
        samples
      );
      if (!updated) return;
      assertPostgresText(updated.metadata);
      await client.query(
        "UPDATE qa.runs SET metadata=$3,usage=$4,cost_usd=COALESCE($5,cost_usd) WHERE project_id=$1 AND id=$2",
        [
          this.project,
          runId,
          updated.metadata,
          JSON.stringify(updated.usage),
          updated.usage?.costUsd,
        ]
      );
    });
  }
  async readFindings(runId: string) {
    publicId.parse(runId);
    const { rows } = await this.db.pool.query(
      `SELECT jsonb_strip_nulls(jsonb_build_object('actor',actor,'step',step,'category',category,'severity',severity,'description',description,'eventSeqs',event_seqs,'shots',shots)) || details AS finding
      FROM qa.findings WHERE project_id=$1 AND run_id=$2 ORDER BY ordinal`,
      [this.project, runId]
    );
    return rows.map((row) => findingSchema.parse(row.finding));
  }
  /** Attach all subsequent writes to this lease's owner/epoch; unfenced writers then fail. */
  async claimRun(runId: string, token: LeaseFence): Promise<PgRunStore> {
    publicId.parse(runId);
    await this.db.transaction(async (client) => {
      const run = await this.lockRun(client, runId);
      this.writable(run);
      await assertFence(client, this.project, token, runId);
      if (run.writer_lease_id && run.writer_lease_id !== token.id) {
        const { rows } = await client.query<{ state: string }>(
          "SELECT state FROM qa.leases WHERE project_id=$1 AND id=$2 FOR UPDATE",
          [this.project, run.writer_lease_id]
        );
        if (rows[0]?.state !== "released")
          throw new Error("Previous run owner requires confirmed cleanup");
      }
      await client.query("UPDATE qa.runs SET writer_lease_id=$3 WHERE project_id=$1 AND id=$2", [
        this.project,
        runId,
        token.id,
      ]);
    });
    return new PgRunStore(this.db, this.project, this.objects, {
      id: token.id,
      owner: token.owner,
      epoch: token.epoch,
      runId,
    });
  }
  async heartbeat(runId: string): Promise<void> {
    await this.db.transaction(async (client) => {
      const run = await this.lockRun(client, runId);
      await this.authorize(client, run);
      this.writable(run);
      await client.query(
        "UPDATE qa.runs SET heartbeat_at=clock_timestamp() WHERE project_id=$1 AND id=$2",
        [this.project, runId]
      );
    });
  }
  async readEvents(runId: string, afterSeq = 0, limit?: number): Promise<RunEvent[]> {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("Invalid event cursor");
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
      throw new Error("Invalid event limit");
    const run = await this.getRun(runId);
    if (!run) throw new Error("Unknown run");
    if (afterSeq >= run.eventIndex.lastSeq) return [];
    // Captured cursor excludes later commits; old chunks need not be downloaded for polling.
    const { rows } = await this.db.pool.query<ChunkRow>(
      `SELECT * FROM qa.event_chunks WHERE project_id=$1 AND run_id=$2 AND state='committed'
      AND last_seq>$4 AND last_seq<=$3 ORDER BY first_seq LIMIT $5`,
      [this.project, runId, run.eventIndex.lastSeq, afterSeq, limit ?? null]
    );
    const chunks: ChunkRow[] = [];
    const events: RunEvent[] = [];
    let available = 0;
    for (const chunk of rows) {
      const segment = await readChunk(this.objects, chunk);
      chunks.push(chunk);
      events.push(...segment);
      available += segment.filter((event) => event.seq > afterSeq).length;
      if (limit !== undefined && available >= limit) break;
    }
    // Partial pages verify each downloaded chunk and their ordering; totals and
    // the committed tail are verified when the read actually reaches that tail.
    if (limit === undefined || available < limit || events.at(-1)?.seq === run.eventIndex.lastSeq)
      this.checkHistory(chunks, events, run.eventIndex, afterSeq === 0);
    else encodeEventsForHistory(events);
    return events.filter((e) => e.seq > afterSeq).slice(0, limit);
  }
  async repairEventIndex(runId: string): Promise<void> {
    const snapshot = await this.getRun(runId);
    if (!snapshot) throw new Error("Unknown run");
    const { rows } = await this.db.pool.query<ChunkRow>(
      `SELECT * FROM qa.event_chunks WHERE project_id=$1 AND run_id=$2 AND state='committed'
      AND last_seq<=$3 ORDER BY first_seq`,
      [this.project, runId, snapshot.eventIndex.lastSeq]
    );
    // Object reads can take minutes. Keep all external I/O outside the row-lock transaction.
    const segments = await this.readSegments(rows);
    this.checkHistory(rows, segments.flat(), snapshot.eventIndex, true);
    await this.db.transaction(async (client) => {
      const run = await this.lockRun(client, runId);
      if (
        Number(run.last_seq) !== snapshot.eventIndex.lastSeq ||
        run.last_t !== snapshot.eventIndex.lastT ||
        run.event_count !== snapshot.eventIndex.count ||
        Number(run.event_bytes) !== snapshot.eventIndex.bytes
      )
        throw new Error("Run cursor changed during repair; retry from a new snapshot");
      await client.query("DELETE FROM qa.events WHERE project_id=$1 AND run_id=$2", [
        this.project,
        runId,
      ]);
      for (let i = 0; i < rows.length; i++)
        await insertEventIndex(client, this.project, runId, rows[i]!.id, segments[i]!);
    });
  }
  async cleanOrphans(graceMs: number): Promise<number> {
    if (!Number.isSafeInteger(graceMs) || graceMs < 60_000)
      throw new Error("Orphan grace must be at least 60000ms");
    await this.db.pool.query(
      `UPDATE qa.event_chunks SET state='abandoned' WHERE project_id=$1 AND state='uploading'
      AND created_at < clock_timestamp()-$2 * interval '1 millisecond'`,
      [this.project, graceMs]
    );
    const { rows } = await this.db.pool.query<ChunkRow>(
      `SELECT * FROM qa.event_chunks WHERE project_id=$1 AND (state='abandoned'
      OR (state='cleaned' AND cleaned_at >= clock_timestamp()-$2 * interval '1 millisecond'))`,
      [this.project, Math.max(graceMs, 86_400_000)]
    );
    // Re-sweep for a bounded late-upload window; keep tombstones to reject stale commits.
    for (const chunk of rows) {
      await this.objects.remove(chunk.object_key);
      await this.db.pool.query(
        "UPDATE qa.event_chunks SET state='cleaned',cleaned_at=clock_timestamp() WHERE project_id=$1 AND run_id=$2 AND id=$3 AND state='abandoned'",
        [this.project, chunk.run_id, chunk.id]
      );
    }
    return rows.length;
  }
  private async lockRun(client: PoolClient, id: string): Promise<RunRow> {
    await this.jobGuard?.(client);
    publicId.parse(id);
    const { rows } = await client.query<RunRow>(
      "SELECT * FROM qa.runs WHERE project_id=$1 AND id=$2 FOR UPDATE",
      [this.project, id]
    );
    if (!rows[0]) throw new Error("Unknown run");
    return rows[0];
  }
  private async authorize(client: PoolClient, run: RunRow) {
    if (run.writer_lease_id) {
      if (!this.fence || run.writer_lease_id !== this.fence.id)
        throw new Error("Stale lease owner or fencing token");
      await assertFence(client, this.project, this.fence, run.id);
    } else if (this.fence) throw new Error("Run has not been claimed by this lease");
  }
  private writable(run: RunRow) {
    if (run.verdict) throw new Error("Run is finished");
  }
  private checkCursor(run: RunRow, events: readonly RunEvent[]) {
    if (events[0] && events[0].seq <= Number(run.last_seq))
      throw new Error("Event sequence must increase");
    if (events[0] && events[0].t < run.last_t) throw new Error("Event time must not decrease");
  }
  private existingChunk(chunk: ChunkRow, hash: string): boolean {
    if (chunk.sha256 !== hash) throw new Error("Batch content does not match the original upload");
    if (["abandoned", "cleaned"].includes(chunk.state))
      throw new Error("Event upload was abandoned; use a new batch ID");
    return chunk.state === "committed";
  }
  private async readSegments(chunks: ChunkRow[]): Promise<RunEvent[][]> {
    const segments: RunEvent[][] = [];
    for (const chunk of chunks) segments.push(await readChunk(this.objects, chunk));
    return segments;
  }
  private checkHistory(
    chunks: ChunkRow[],
    events: RunEvent[],
    cursor: { count: number; bytes: number; lastSeq: number; lastT: number },
    full: boolean
  ): void {
    encodeEventsForHistory(events);
    if (
      (full &&
        (events.length !== cursor.count ||
          chunks.reduce((sum, c) => sum + c.bytes, 0) !== cursor.bytes)) ||
      (events.at(-1)?.seq ?? 0) !== cursor.lastSeq ||
      (events.at(-1)?.t ?? 0) !== cursor.lastT
    )
      throw new Error("Event chunk integrity does not match the committed cursor");
  }
  private async projectEvents(client: PoolClient, runId: string, events: readonly RunEvent[]) {
    for (const e of events) {
      if (e.kind === "run_phase")
        await client.query("UPDATE qa.runs SET phase=$3 WHERE project_id=$1 AND id=$2", [
          this.project,
          runId,
          e.phase,
        ]);
      const wait = leaseWait(e);
      if (wait !== undefined)
        await client.query(
          "UPDATE qa.runs SET lease_wait=$3::jsonb WHERE project_id=$1 AND id=$2",
          [this.project, runId, wait && JSON.stringify(wait)]
        );
      if (e.kind === "usage" && e.costUsd !== undefined)
        await client.query(
          "UPDATE qa.runs SET cost_usd=cost_usd+$3 WHERE project_id=$1 AND id=$2",
          [this.project, runId, e.costUsd]
        );
      if (e.kind === "step_started") {
        await client.query(
          `INSERT INTO qa.lanes(project_id,run_id,actor,status,started_at) VALUES($1,$2,$3,'running',$4) ON CONFLICT DO NOTHING`,
          [this.project, runId, e.actor, e.t]
        );
        await client.query(
          `INSERT INTO qa.step_runs(project_id,run_id,actor,step,seq,status,started_at) VALUES($1,$2,$3,$4,$5,'running',$6)`,
          [this.project, runId, e.actor, e.step, e.seq, e.t]
        );
      }
      if (e.kind === "step_finished")
        await client.query(
          `UPDATE qa.step_runs SET status=$5,finished_at=$6 WHERE project_id=$1 AND run_id=$2 AND seq=(
        SELECT seq FROM qa.step_runs WHERE project_id=$1 AND run_id=$2 AND step=$3 AND ($4::text IS NULL OR actor=$4) AND status='running' ORDER BY seq DESC LIMIT 1)`,
          [this.project, runId, e.step, e.actor, e.status, e.t]
        );
    }
  }
}
/** The wait an event starts (a value) or ends (null); undefined when it changes neither. */
function leaseWait(e: RunEvent): LeaseWait | null | undefined {
  if (e.kind === "run_phase") return e.phase === "leasing" ? { t: e.t, resources: null } : null;
  if (e.kind === "lease_requested")
    return {
      t: e.t,
      resources: e.resources.map(({ actor, kind, count, resource, step }) => ({
        actor,
        kind,
        count,
        ...(resource !== undefined && { resource }),
        ...(step !== undefined && { step }),
      })),
    };
  if (e.kind === "lease_acquired" || e.kind === "lease_failed") return null;
  return undefined;
}
function encodeEventsForHistory(events: RunEvent[]) {
  let seq = 0,
    t = 0;
  for (const event of events) {
    if (event.seq <= seq || event.t < t)
      throw new Error("Event chunk integrity has overlapping or decreasing history");
    seq = event.seq;
    t = event.t;
  }
}
