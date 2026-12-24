import { publicRunUsage } from "@corvo/qa-engine";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readExecutionSnapshot, readResultTrace } from "@corvo/qa-engine/protocol";
import type { SecretRedactor, RunUsage } from "@corvo/qa-engine";
import {
  batchDtoSchema,
  publicationSchemas,
  artifactPathSchema,
  type BatchDto,
  type SubmitBatch,
  type RunDto,
  type RunEvent,
  type LeaseDto,
  type PublicationKind,
  type Publication,
  type PublishedRead,
  type SnapshotRead,
} from "@corvo/qa-engine/protocol";
import { QaDatabase, assertPostgresText } from "../db/database";
import { publicId } from "../public-id";
import { PgRunStore } from "../adapters/pg-run-store";
import { buildResultTrace } from "../result-trace";
import type { EventObjects } from "../db/event-chunks";

export class Conflict extends Error {}
export interface ServerRepository {
  recentUsage?(flow: string): Promise<RunUsage[]>;
  submit(
    userId: string,
    trigger: BatchDto["trigger"],
    key: string,
    request: SubmitBatch
  ): Promise<BatchDto>;
  batches(limit: number, offset: number): Promise<BatchDto[]>;
  batch(id: string): Promise<BatchDto | undefined>;
  run(id: string): Promise<RunDto | undefined>;
  events(id: string, after: number, limit: number): Promise<RunEvent[]>;
  cancel(id: string, userId: string): Promise<boolean>;
  rerun(id: string, userId: string, key: string): Promise<BatchDto | undefined>;
  leases(): Promise<LeaseDto[]>;
  publish(kind: PublicationKind, input: Publication): Promise<void>;
  published(kind: PublicationKind): Promise<PublishedRead>;
  snapshot(id: string): Promise<SnapshotRead | undefined>;
  artifact(
    id: string,
    path: string
  ): Promise<{ data: Uint8Array; shotMasked?: boolean } | undefined>;
}
export class PgServerRepository implements ServerRepository {
  private readonly runs: PgRunStore;
  constructor(
    private readonly db: QaDatabase,
    private readonly project: string,
    private readonly objects: EventObjects,
    private readonly redactor: SecretRedactor
  ) {
    publicId.parse(project);
    this.runs = new PgRunStore(db, project, objects);
  }
  async submit(userId: string, trigger: BatchDto["trigger"], key: string, request: SubmitBatch) {
    assertPostgresText(request);
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([trigger, request]))
      .digest("hex");
    return this.db.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        JSON.stringify([this.project, userId, key]),
      ]);
      const existing = await client.query<{ fingerprint: string; response: BatchDto }>(
        "SELECT fingerprint,response FROM qa.server_submissions WHERE project_id=$1 AND principal_id=$2 AND idempotency_key=$3",
        [this.project, userId, key]
      );
      if (existing.rows[0]) {
        if (existing.rows[0].fingerprint !== fingerprint)
          throw new Conflict("Idempotency key already used");
        return publicBatch(existing.rows[0].response);
      }
      const response: BatchDto = {
        schemaVersion: 1,
        projectId: this.project,
        id: randomUUID(),
        trigger,
        createdAt: new Date().toISOString(),
        request,
      };
      await client.query(
        "INSERT INTO qa.batches(project_id,id,trigger,target,commit,created_by) VALUES($1,$2,$3,$4,$5,$6)",
        [this.project, response.id, trigger, request.target, request.commit, userId]
      );
      await client.query(
        "INSERT INTO qa.server_submissions(project_id,principal_id,idempotency_key,fingerprint,batch_id,response,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [this.project, userId, key, fingerprint, response.id, response, response.createdAt]
      );
      for (const flow of request.flows) {
        const runId = randomUUID();
        const resultTrace = buildResultTrace({
          projectId: this.project,
          flow,
          attemptId: runId,
          started: false,
          batchId: response.id,
          target: request.target,
          commit: request.commit,
          context: request.runContext,
          parameters: { runtime: request.runtime, modelAccess: request.modelAccess },
        });
        await client.query(
          "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,metadata) VALUES($1,$2,$3,$4,$5,$6)",
          [this.project, runId, response.id, flow, Date.now(), { resultTrace }]
        );
        await client.query("INSERT INTO qa.jobs(project_id,id,run_id) VALUES($1,$2,$3)", [
          this.project,
          randomUUID(),
          runId,
        ]);
      }
      return response;
    });
  }
  async batches(limit: number, offset: number) {
    const { rows } = await this.db.pool.query<{ response: unknown }>(
      "SELECT response FROM qa.server_submissions WHERE project_id=$1 ORDER BY created_at DESC NULLS LAST,batch_id LIMIT $2 OFFSET $3",
      [this.project, limit, offset]
    );
    return rows.map((r) => publicBatch(r.response));
  }
  recentUsage(flow: string) {
    return this.runs.recentUsage(flow);
  }
  async batch(id: string) {
    const { rows } = await this.db.pool.query<{ response: unknown }>(
      "SELECT response FROM qa.server_submissions WHERE project_id=$1 AND batch_id=$2",
      [this.project, id]
    );
    return rows[0]
      ? { ...publicBatch(rows[0].response), usage: await this.runs.queries.batchUsage(id) }
      : undefined;
  }
  async run(id: string): Promise<RunDto | undefined> {
    const run = await this.runs.getRun(id);
    if (!run) return undefined;
    return {
      schemaVersion: 1,
      projectId: this.project,
      id,
      flow: run.run.flow,
      startedAt: run.run.startedAt,
      lastSeq: run.eventIndex.lastSeq,
      result: run.result
        ? {
            verdict: run.result.verdict,
            finishedAt: run.result.finishedAt,
            ...(run.result.usage && { usage: publicRunUsage(run.result.usage) }),
            costStatus: run.result.costStatus,
            ...(run.result.errorReason && { errorReason: run.result.errorReason }),
          }
        : null,
    };
  }
  async events(id: string, after: number, limit: number) {
    return (await this.runs.readEvents(id, after, limit)).map((event) =>
      event.kind === "usage" && event.costUsd !== undefined
        ? { ...event, costUsd: Number(event.costUsd.toFixed(6)) }
        : event
    );
  }
  async cancel(id: string, userId: string) {
    // Ownership is checked in SQL as well as project scope. The worker owns stage termination.
    const result = await this.db.pool.query(
      `UPDATE qa.jobs SET state='cancel-requested' WHERE project_id=$1 AND run_id=$2 AND state IN ('queued','claimed','running','cancel-requested') AND EXISTS (
      SELECT 1 FROM qa.runs r JOIN qa.batches b ON b.project_id=r.project_id AND b.id=r.batch_id WHERE r.project_id=$1 AND r.id=$2 AND b.created_by=$3) RETURNING id`,
      [this.project, id, userId]
    );
    return !!result.rowCount;
  }
  async rerun(id: string, userId: string, key: string) {
    const { rows } = await this.db.pool.query<{ response: BatchDto; flow: string }>(
      `SELECT s.response,r.flow FROM qa.runs r JOIN qa.server_submissions s ON s.project_id=r.project_id AND s.batch_id=r.batch_id WHERE r.project_id=$1 AND r.id=$2 AND s.principal_id=$3`,
      [this.project, id, userId]
    );
    if (!rows[0]) return undefined;
    return this.submit(userId, "developer", `rerun-${id}-${key}`, {
      ...publicBatch(rows[0].response).request,
      flows: [rows[0].flow],
    });
  }
  async leases(): Promise<LeaseDto[]> {
    const { rows } = await this.db.pool.query<{
      id: string;
      run_id: string;
      state: LeaseDto["state"];
      expires_at: Date;
    }>(
      "SELECT id,run_id,state,expires_at FROM qa.leases WHERE project_id=$1 ORDER BY id LIMIT 1000",
      [this.project]
    );
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      state: r.state,
      expiresAt: r.expires_at.toISOString(),
    }));
  }
  async publish(kind: PublicationKind, input: Publication) {
    const document = publicationSchemas[kind].parse(input);
    if (document.projectId !== this.project) throw new Error("Publication scope mismatch");
    assertPostgresText(document);
    // Reject leaked values instead of persisting a mutated revision under the original digest.
    if (this.redactor.contains(JSON.stringify(document))) throw new Error("Unsafe publication");
    await this.db.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        JSON.stringify([this.project, kind]),
      ]);
      const { rows } = await client.query<{ document: Publication }>(
        "SELECT document FROM qa.read_publications WHERE project_id=$1 AND kind=$2",
        [this.project, kind]
      );
      const previous = rows[0]?.document;
      if (
        previous &&
        (Date.parse(previous.capturedAt) > Date.parse(document.capturedAt) ||
          (Date.parse(previous.capturedAt) === Date.parse(document.capturedAt) &&
            !isDeepStrictEqual(previous, document)))
      )
        throw new Conflict("Publication is older than the stored revision");
      await client.query(
        "INSERT INTO qa.read_publications(project_id,kind,document) VALUES($1,$2,$3) ON CONFLICT(project_id,kind) DO UPDATE SET document=EXCLUDED.document",
        [this.project, kind, document]
      );
    });
  }
  async published(kind: PublicationKind): Promise<PublishedRead> {
    const { rows } = await this.db.pool.query<{ document: unknown }>(
      "SELECT document FROM qa.read_publications WHERE project_id=$1 AND kind=$2",
      [this.project, kind]
    );
    const base = { schemaVersion: 1 as const, projectId: this.project };
    if (!rows[0]) return { ...base, state: "not-recorded" };
    const parsed = publicationSchemas[kind].safeParse(rows[0].document);
    return parsed.success && parsed.data.projectId === this.project
      ? { ...base, state: "recorded", publication: parsed.data }
      : { ...base, state: "unknown" };
  }
  async snapshot(id: string): Promise<SnapshotRead | undefined> {
    const run = await this.runs.getRun(id);
    if (!run) return undefined;
    const read = readExecutionSnapshot(run.run.metadata?.executionSnapshot);
    const base = { schemaVersion: 1 as const, projectId: this.project, runId: id };
    if (read.status === "recorded" && read.snapshot.projectId === this.project)
      return { ...base, state: "recorded", snapshot: read.snapshot };
    return { ...base, state: read.status === "not-recorded" ? "not-recorded" : "unknown" };
  }
  async artifact(id: string, path: string) {
    artifactPathSchema.parse(path);
    const { rows } = await this.db.pool.query<{
      object_key: string;
      bytes: string;
      sha256: string;
    }>(
      "SELECT object_key,bytes,sha256 FROM qa.artifacts WHERE project_id=$1 AND run_id=$2 AND path=$3",
      [this.project, id, path]
    );
    const artifact = rows[0];
    if (!artifact) return undefined;
    // Publication requires a worker-issued passing receipt matching the exact object digest.
    const run = await this.runs.getRun(id);
    const receipt = z
      .object({ status: z.literal("passed"), files: z.record(z.string(), z.string()) })
      .safeParse(run?.run.metadata?.artifactScan);
    if (
      !receipt.success ||
      receipt.data.files[path] !== artifact.sha256 ||
      Number(artifact.bytes) > 64 * 1024 * 1024
    )
      throw new Error("Artifact is unavailable");
    const data = await this.objects.read(artifact.object_key);
    if (
      data.byteLength !== Number(artifact.bytes) ||
      createHash("sha256").update(data).digest("hex") !== artifact.sha256 ||
      this.redactor.contains(Buffer.from(data).toString("utf8"))
    )
      throw new Error("Artifact is unavailable");
    if (path.endsWith(".png")) {
      const trace = readResultTrace(run?.run.metadata?.resultTrace);
      const shotMasked =
        trace.status === "recorded" &&
        trace.trace.attemptId === id &&
        trace.trace.evidence?.find((ref) => ref.path === path)?.shotMasked === true;
      return { data, shotMasked };
    }
    return { data };
  }
}
function publicBatch(input: unknown): BatchDto {
  // Older submissions persist the private credential owner inside their response JSON.
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const fields = { ...input };
    if ("createdBy" in fields) delete fields.createdBy;
    return batchDtoSchema.parse(fields);
  }
  return batchDtoSchema.parse(input);
}
