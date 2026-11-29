import { ARTIFACT_NAMESPACES } from "@corvo/qa-engine";
import { z } from "zod";
import type { PoolClient } from "pg";
import { lockJob, type JobToken } from "../../worker/queue";
import { QaDatabase } from "../../db/database";
import { publicId } from "../../public-id";
import { artifactScanSchema, type ArtifactScan } from "../../artifact-scan";
import type { ArtifactCatalog, ArtifactRun, StoredArtifact } from "./artifact-store";
import { recordingFreeReport } from "./artifact-store";
import { sha256 } from "../../db/event-chunks";

interface RunRow {
  batch_id: string | null;
  started_at: number;
  verdict: string | null;
  metadata: unknown;
}
function access(row: RunRow): ArtifactRun {
  const metadata = z
    .object({
      recordKeep: z.enum(["all", "failed"]),
      artifactScan: artifactScanSchema.optional(),
      artifactScanPending: artifactScanSchema.optional(),
    })
    .parse(row.metadata);
  const pending = metadata.artifactScanPending ?? metadata.artifactScan;
  return {
    batchId: publicId.parse(row.batch_id),
    startedAt: row.started_at,
    verdict: row.verdict,
    keep: metadata.recordKeep,
    scanned: pending?.status === "passed" ? pending.files : {},
    publishedScanned: metadata.artifactScan?.status === "passed" ? metadata.artifactScan.files : {},
  };
}
export class PgArtifactCatalog implements ArtifactCatalog {
  private readonly job?: JobToken;
  constructor(
    private readonly db: QaDatabase,
    private readonly projectId: string,
    job?: JobToken
  ) {
    publicId.parse(projectId);
    this.job = job ? { ...job } : undefined;
  }
  private async authorize(client: PoolClient, runId: string) {
    if (this.job) {
      if (this.job.projectId !== this.projectId || this.job.runId !== runId)
        throw new Error("Artifact job scope denied");
      await lockJob(client, this.job);
      return;
    }
    const queued = await client.query(
      "SELECT id FROM qa.jobs WHERE project_id=$1 AND run_id=$2 FOR UPDATE",
      [this.projectId, runId]
    );
    if (queued.rowCount) throw new Error("Artifact job ownership required");
  }
  async recordScan(runId: string, input: ArtifactScan) {
    publicId.parse(runId);
    const scan = artifactScanSchema.parse(input);
    await this.db.transaction(async (client) => {
      await this.authorize(client, runId);
      const result = await client.query(
        "UPDATE qa.runs SET metadata=jsonb_set(COALESCE(metadata,'{}'),'{artifactScanPending}',$3::jsonb) WHERE project_id=$1 AND id=$2",
        [this.projectId, runId, JSON.stringify(scan)]
      );
      if (result.rowCount !== 1) throw new Error("Artifact run scope denied");
    });
  }
  async clear(runId: string) {
    publicId.parse(runId);
    await this.db.transaction(async (client) => {
      await this.authorize(client, runId);
      const { rows } = await client.query<RunRow>(
        "SELECT batch_id,started_at,verdict,metadata FROM qa.runs WHERE project_id=$1 AND id=$2 FOR UPDATE",
        [this.projectId, runId]
      );
      if (!rows[0]) throw new Error("Artifact run scope denied");
      const run = access(rows[0]);
      if (run.keep !== "failed" || run.verdict !== "passed")
        throw new Error("Artifact publication policy changed");
      await client.query(
        "DELETE FROM qa.artifacts WHERE project_id=$1 AND run_id=$2 AND NOT(path='report.html' AND sha256=$3)",
        [this.projectId, runId, sha256(recordingFreeReport(runId))]
      );
    });
  }
  async run(runId: string) {
    publicId.parse(runId);
    const { rows } = await this.db.pool.query<RunRow>(
      "SELECT batch_id,started_at,verdict,metadata FROM qa.runs WHERE project_id=$1 AND id=$2",
      [this.projectId, runId]
    );
    return rows[0] ? access(rows[0]) : undefined;
  }
  async artifact(runId: string, path: string): Promise<StoredArtifact | undefined> {
    publicId.parse(runId);
    const { rows } = await this.db.pool.query<{
      object_key: string;
      bytes: string;
      sha256: string;
    }>(
      "SELECT object_key,bytes,sha256 FROM qa.artifacts WHERE project_id=$1 AND run_id=$2 AND path=$3",
      [this.projectId, runId, path]
    );
    const row = rows[0];
    return row
      ? {
          path,
          contentType: "application/octet-stream",
          bytes: Number(row.bytes),
          objectKey: row.object_key,
          sha256: row.sha256,
        }
      : undefined;
  }
  async commit(runId: string, artifacts: StoredArtifact[]) {
    publicId.parse(runId);
    await this.db.transaction(async (client) => {
      await this.authorize(client, runId);
      const { rows } = await client.query<RunRow>(
        "SELECT batch_id,started_at,verdict,metadata FROM qa.runs WHERE project_id=$1 AND id=$2 FOR UPDATE",
        [this.projectId, runId]
      );
      if (!rows[0]) throw new Error("Artifact run scope denied");
      const run = access(rows[0]);
      if (Date.now() >= run.startedAt + 30 * 24 * 60 * 60 * 1000)
        throw new Error("Artifact retention expired");
      const published = { ...run.publishedScanned };
      for (const artifact of artifacts) {
        if (
          run.scanned[artifact.path] !== artifact.sha256 ||
          (run.keep === "failed" &&
            run.verdict === "passed" &&
            (artifact.path !== "report.html" ||
              artifact.sha256 !== sha256(recordingFreeReport(runId))))
        )
          throw new Error("Artifact publication policy changed");
        const prefixes = ARTIFACT_NAMESPACES.map(
          (namespace) => `${namespace}/${this.projectId}/${run.batchId}/${runId}/`
        );
        if (!prefixes.some((prefix) => artifact.objectKey.startsWith(prefix)))
          throw new Error("Artifact object scope denied");
        await client.query(
          `INSERT INTO qa.artifacts(project_id,run_id,path,kind,object_key,bytes,sha256) VALUES($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT(project_id,run_id,path) DO UPDATE SET object_key=EXCLUDED.object_key,bytes=EXCLUDED.bytes,sha256=EXCLUDED.sha256`,
          [
            this.projectId,
            runId,
            artifact.path,
            artifact.path === "report.html" ? "report" : "recording",
            artifact.objectKey,
            artifact.bytes,
            artifact.sha256,
          ]
        );
        published[artifact.path] = artifact.sha256;
      }
      await client.query(
        "UPDATE qa.runs SET metadata=jsonb_set(metadata,'{artifactScan}',$3::jsonb) WHERE project_id=$1 AND id=$2",
        [
          this.projectId,
          runId,
          JSON.stringify({ status: "passed", files: published, findings: [] }),
        ]
      );
    });
  }
}
