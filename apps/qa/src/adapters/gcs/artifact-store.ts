import { ARTIFACT_NAMESPACES, type ArtifactStore, type SecretRedactor } from "@corvo/qa-engine";
import {
  artifactSchema,
  type Artifact,
  type FlushArtifactsRequest,
} from "@corvo/qa-engine/protocol";
import { z } from "zod";
import { sha256 } from "../../db/event-chunks";
import { publicId } from "../../public-id";
import { errorCode, objectPath, type GcsClient } from "./client";
import type { ArtifactScan } from "../../artifact-scan";
import { scanUpload } from "./scan-upload";
import { assertReplayComplete } from "./replay-completeness";

export const UPLOAD_TTL_MS = 60 * 60 * 1000;
export const REPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export interface ArtifactRun {
  batchId: string;
  startedAt: number;
  keep: "all" | "failed";
  verdict: string | null;
  // Supplied only by the trusted scanner, never by stage or HTTP request bodies.
  scanned: Record<string, string>;
  publishedScanned: Record<string, string>;
}
export interface StoredArtifact extends Artifact {
  objectKey: string;
  sha256: string;
}
export interface ArtifactCatalog {
  run(runId: string): Promise<ArtifactRun | undefined>;
  artifact(runId: string, path: string): Promise<StoredArtifact | undefined>;
  commit(runId: string, artifacts: StoredArtifact[]): Promise<void>;
  clear(runId: string): Promise<void>;
  recordScan(runId: string, scan: ArtifactScan): Promise<void>;
}
function emptyReport(runId: string, title: string): Uint8Array {
  publicId.parse(runId);
  return Buffer.from(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'"><title>${title}</title><h1>Run ${runId}: passed</h1><p>Recording removed by keep: failed.</p></html>`
  );
}
export function recordingFreeReport(runId: string): Uint8Array {
  return emptyReport(runId, "open-qa report");
}
function isRecordingFreeReport(runId: string, hash: string): boolean {
  return sha256(recordingFreeReport(runId)) === hash;
}
function removed(run: ArtifactRun) {
  return run.keep === "failed" && run.verdict === "passed";
}
function allowed(run: ArtifactRun, path: string) {
  objectPath(path);
  if (
    path === "run.json" ||
    path.startsWith("run.json/") ||
    /^uploads-/.test(path) ||
    /\.(mp4|zip)$/i.test(path)
  )
    throw new Error("Reserved artifact path");
  if (removed(run) && path !== "report.html")
    throw new Error("Recording removed by retention policy");
}

export class GcsArtifactStore implements ArtifactStore {
  constructor(
    private readonly client: GcsClient,
    private readonly projectId: string,
    private readonly catalog: ArtifactCatalog,
    private readonly now: () => number = Date.now
  ) {
    publicId.parse(projectId);
  }
  private async run(runId: string) {
    publicId.parse(runId);
    const run = await this.catalog.run(runId);
    if (!run) throw new Error("Artifact run scope denied");
    publicId.parse(run.batchId);
    if (!Number.isFinite(run.startedAt) || this.now() >= run.startedAt + RETENTION_MS)
      throw new Error("Artifact retention expired");
    return run;
  }
  private key(runId: string, run: ArtifactRun, snapshot: string, path: string) {
    publicId.parse(snapshot);
    objectPath(path);
    return `open-qa-runs/${this.projectId}/${run.batchId}/${runId}/${snapshot}/${path}`;
  }
  private verify(runId: string, run: ArtifactRun, artifact: Artifact, data: Uint8Array) {
    allowed(run, artifact.path);
    if (data.byteLength !== artifact.bytes || data.byteLength > 64 * 1024 * 1024)
      throw new Error("Artifact byte count does not match data or exceeds limit");
    const hash = sha256(data);
    if (run.scanned[artifact.path] !== hash)
      throw new Error("Artifact has no matching secret scan");
    if (removed(run) && !isRecordingFreeReport(runId, hash))
      throw new Error("Report must exclude removed recordings");
    return hash;
  }
  async put(runId: string, input: Artifact, data: Uint8Array): Promise<void> {
    const artifact = artifactSchema.parse(input);
    const run = await this.run(runId);
    const hash = this.verify(runId, run, artifact, data);
    const objectKey = this.key(runId, run, hash, artifact.path);
    try {
      await this.client.write(objectKey, data);
    } catch (error) {
      // eslint-disable-next-line preserve-caught-error -- SDK causes may expose signed URLs or credentials.
      if (errorCode(error) !== 412) throw new Error("GCS artifact upload failed");
      await this.verifyObject(runId, run, { ...artifact, objectKey, sha256: hash });
    }
    await this.catalog.commit(runId, [{ ...artifact, objectKey, sha256: hash }]);
  }
  async uploadDestination(
    runId: string,
    snapshot: string,
    paths: string[]
  ): Promise<FlushArtifactsRequest["destination"]> {
    const run = await this.run(runId);
    if (removed(run)) throw new Error("Recording removed by retention policy");
    const urls: Record<string, string> = {};
    if (paths.length > 10000 || new Set(paths).size !== paths.length)
      throw new Error("Invalid artifact upload inventory");
    const keys = paths.map((path) => {
      allowed(run, path);
      return this.key(runId, run, snapshot, path);
    });
    // Persist reservations before issuing any URL. Retention seals even uploads
    // that have not arrived yet; no signed URL is persisted in this manifest.
    const reservation = Buffer.from(JSON.stringify(keys));
    const reservationKey = this.key(runId, run, snapshot, `uploads-${sha256(reservation)}.json`);
    try {
      await this.client.write(reservationKey, reservation);
    } catch (error) {
      // eslint-disable-next-line preserve-caught-error -- SDK causes may expose signed URLs or credentials.
      if (errorCode(error) !== 412) throw new Error("GCS upload reservation failed");
    }
    if (removed(await this.run(runId))) throw new Error("Recording removed by retention policy");
    for (const path of paths) {
      allowed(run, path);
      const object = this.key(runId, run, snapshot, path);
      try {
        urls[path] = await this.client.sign(object, {
          version: "v4",
          action: "write",
          expires: Math.min(this.now() + UPLOAD_TTL_MS, run.startedAt + RETENTION_MS),
          contentType: "application/octet-stream",
          extensionHeaders: {
            "x-goog-if-generation-match": "0",
            "Cache-Control": "private, no-store",
          },
        });
      } catch {
        throw new Error("GCS artifact signing failed");
      }
    }
    return { type: "signed-urls", urls, snapshot };
  }
  async commitUpload(runId: string, snapshot: string, inputs: Artifact[]): Promise<void> {
    const run = await this.run(runId);
    const artifacts: StoredArtifact[] = [];
    const files = new Map<string, Uint8Array>();
    if (new Set(inputs.map((a) => a.path)).size !== inputs.length)
      throw new Error("Duplicate artifact path");
    const validated = z.array(artifactSchema).max(10000).parse(inputs);
    if (validated.reduce((total, artifact) => total + artifact.bytes, 0) > 256 * 1024 * 1024)
      throw new Error("Artifact snapshot exceeds limit");
    for (const artifact of validated) {
      const stored = {
        ...artifact,
        objectKey: this.key(runId, run, snapshot, artifact.path),
        sha256: run.scanned[artifact.path] ?? "",
      };
      files.set(artifact.path, await this.verifyObject(runId, run, stored));
      artifacts.push(stored);
    }
    assertReplayComplete(files);
    await this.catalog.commit(runId, artifacts);
  }
  async scanUpload(
    runId: string,
    snapshot: string,
    inputs: Artifact[],
    redactor: SecretRedactor,
    scratch: string
  ): Promise<void> {
    const run = await this.run(runId);
    const artifacts = z.array(artifactSchema).max(10000).parse(inputs);
    if (new Set(artifacts.map((a) => a.path)).size !== artifacts.length)
      throw new Error("Duplicate artifact path");
    // Validate the complete inventory before performing any object reads or disk writes.
    for (const artifact of artifacts) {
      allowed(run, artifact.path);
      this.key(runId, run, snapshot, artifact.path);
    }
    let scan: ArtifactScan;
    try {
      scan = await scanUpload(runId, artifacts, redactor, scratch, (artifact) =>
        this.client.read(this.key(runId, run, snapshot, artifact.path))
      );
    } catch {
      throw new Error("Artifact scan unavailable");
    }
    await this.catalog.recordScan(runId, scan);
    if (scan.status !== "passed") throw new Error("Artifact sharing blocked");
  }
  private async verifyObject(runId: string, run: ArtifactRun, artifact: StoredArtifact) {
    let data: Uint8Array;
    try {
      data = await this.client.read(artifact.objectKey);
    } catch {
      throw new Error("GCS artifact unavailable");
    }
    if (this.verify(runId, run, artifact, data) !== artifact.sha256)
      throw new Error("Artifact digest mismatch");
    return data;
  }
  async signedUrl(runId: string, path: string, expiresInMs = REPORT_TTL_MS): Promise<string> {
    if (!Number.isSafeInteger(expiresInMs) || expiresInMs <= 0 || expiresInMs > REPORT_TTL_MS)
      throw new Error("Artifact URL expiry must be at most seven days");
    const run = await this.run(runId);
    allowed(run, path);
    const artifact = await this.catalog.artifact(runId, path);
    if (!artifact || artifact.path !== path) throw new Error("Artifact unavailable");
    const prefixes = ARTIFACT_NAMESPACES.map(
      (namespace) => `${namespace}/${this.projectId}/${run.batchId}/${runId}/`
    );
    objectPath(artifact.objectKey);
    if (
      !prefixes.some((prefix) => artifact.objectKey.startsWith(prefix)) ||
      !artifact.objectKey.endsWith(`/${path}`)
    )
      throw new Error("Artifact object scope denied");
    await this.verifyObject(runId, { ...run, scanned: run.publishedScanned }, artifact);
    try {
      return await this.client.sign(artifact.objectKey, {
        version: "v4",
        action: "read",
        expires: Math.min(this.now() + expiresInMs, run.startedAt + RETENTION_MS),
        responseDisposition: `attachment; filename="${path.split("/").at(-1)!}"`,
        responseType: "application/octet-stream",
      });
    } catch {
      throw new Error("GCS artifact signing failed");
    }
  }
  reportUrl(runId: string) {
    return this.signedUrl(runId, "report.html", REPORT_TTL_MS);
  }

  /** Call after committing the passed verdict/keep policy, before publishing the safe report.
   * Empty generations revoke old GET contents and prevent late signed PUTs from resurrecting them.
   * On failure retry this operation; no download is authorized while the policy disallows it.
   */
  async pruneRecordings(runId: string): Promise<void> {
    const run = await this.run(runId);
    if (!removed(run)) throw new Error("Recording retention requires a passed keep-failed run");
    try {
      for (const namespace of ARTIFACT_NAMESPACES) {
        const prefix = `${namespace}/${this.projectId}/${run.batchId}/${runId}/`;
        for await (const key of this.client.list(prefix)) {
          objectPath(key);
          if (!key.startsWith(prefix)) throw new Error("Artifact object scope denied");
          if (/\/uploads-[a-f0-9]{64}\.json$/.test(key)) {
            const data = await this.client.read(key);
            if (data.length) {
              for (const planned of z
                .array(z.string())
                .max(10000)
                .parse(JSON.parse(Buffer.from(data).toString("utf8")))) {
                objectPath(planned);
                if (!planned.startsWith(prefix)) throw new Error("Artifact object scope denied");
                await this.client.erase(planned);
              }
            }
            // Reservations remain for retry, including interrupted cleanup.
          } else if (
            key !== this.key(runId, run, sha256(recordingFreeReport(runId)), "report.html")
          )
            await this.client.erase(key);
        }
      }
    } catch {
      throw new Error("GCS recording cleanup failed");
    }
    await this.catalog.clear(runId);
  }
}
