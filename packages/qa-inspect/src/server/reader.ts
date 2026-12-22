import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  explorationSchema,
  findingSchema,
  artifactScanSchema,
  readExecutionSnapshot,
  readResultTrace,
  runEventSchema,
  runUsageSchema,
  summarizeAcceptance,
  type RunEvent,
} from "@corvo/qa-engine/protocol";
import { projectRun } from "../projection";
import { readClassificationHistory } from "./classification";
import { hasCode, ArtifactReader, MAX_ARTIFACT_BYTES } from "./files";

const number = z.number().safe().nonnegative();
const metadataSchema = z.object({
  exploration: explorationSchema.optional(),
  findings: z.array(findingSchema.nullable().catch(null)).catch([]),
  classification: z.unknown().optional(),
  classificationLabels: z.unknown().optional(),
  run: z.object({
    id: z.string(),
    flow: z.string(),
    startedAt: number,
    metadata: z
      .object({
        mode: z.unknown().optional(),
        target: z.unknown().optional(),
        artifactScan: z.unknown().optional(),
        executionSnapshot: z.unknown().optional(),
        resultTrace: z.unknown().optional(),
      })
      .optional(),
  }),
  eventIndex: z.object({
    bytes: number.int(),
    count: number.int(),
    lastSeq: number.int(),
    lastT: number,
  }),
  result: z
    .object({
      verdict: z.string(),
      finishedAt: number,
      reason: z.string().optional(),
      // Older or damaged usage must not hide the run; budget readers treat it as unrecorded.
      usage: runUsageSchema.optional().catch(undefined),
      errorReason: z.literal("budget").optional().catch(undefined),
    })
    .optional(),
});
export class RunReadError extends Error {
  constructor() {
    super("Could not read QA run data");
  }
}
function decode(bytes: Buffer): unknown {
  return JSON.parse(bytes.toString("utf8")) as unknown;
}
// Hash the stored finding values before schema parsing can strip fields or substitute nulls.
export function findingsDigest(record: unknown) {
  const { findings } = z.object({ findings: z.unknown().optional() }).parse(record);
  return createHash("sha256")
    .update(JSON.stringify(findings ?? []))
    .digest("hex");
}
function pageLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Page limit must be between 1 and 1000");
}
export type RunMetadata = Awaited<ReturnType<FileRunReader["readMetadata"]>>;
export class FileRunReader {
  private readonly files: ArtifactReader;
  constructor(
    qaRoot: string,
    private readonly project?: string
  ) {
    this.files = new ArtifactReader(qaRoot);
  }
  private directory(id: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) throw new Error("Invalid run ID");
    return `runs/${id}`;
  }
  async readMetadata(id: string, verifyFindings = false) {
    const directory = this.directory(id);
    try {
      const raw = decode(await this.files.read(`${directory}/run.json`, 8 * 1024 * 1024));
      const stored = metadataSchema.parse(raw);
      if (stored.run.id !== id) throw new RunReadError();
      const { metadata, ...run } = stored.run;
      const executionSnapshot = readExecutionSnapshot(metadata?.executionSnapshot);
      const resultTrace = readResultTrace(metadata?.resultTrace);
      const legacyTarget = metadata?.target;
      const target =
        executionSnapshot.status === "recorded"
          ? executionSnapshot.snapshot.target.name
          : executionSnapshot.status === "not-recorded" &&
              typeof legacyTarget === "string" &&
              /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(legacyTarget)
            ? legacyTarget
            : null;
      const scan = artifactScanSchema.safeParse(metadata?.artifactScan);
      return {
        findings: stored.findings,
        verifiedFindingsSha256:
          verifyFindings &&
          scan.success &&
          scan.data.findingsSha256 &&
          findingsDigest(raw) === scan.data.findingsSha256
            ? scan.data.findingsSha256
            : undefined,
        scannedFiles: scan.success ? scan.data.files : undefined,
        shareable: scan.success && scan.data.status === "passed" && !scan.data.findings.length,
        secretScanFailed: z
          .object({ status: z.literal("secret-leak") })
          .safeParse(metadata?.artifactScan).success,
        target,
        ...(metadata?.mode === "explore" && { mode: "explore" as const }),
        ...(stored.exploration && { exploration: stored.exploration }),
        run,
        eventIndex: stored.eventIndex,
        result: stored.result ?? null,
        executionSnapshot,
        resultTrace,
        classificationHistory: readClassificationHistory(
          stored.classification,
          stored.classificationLabels,
          this.project ??
            (executionSnapshot.status === "recorded"
              ? executionSnapshot.snapshot.projectId
              : undefined)
        ),
      };
    } catch {
      throw new RunReadError();
    }
  }
  async readEvents(id: string, options: { afterSeq?: number; limit?: number } = {}) {
    const limit = options.limit ?? 200;
    pageLimit(limit);
    const after = options.afterSeq ?? 0;
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid event cursor");
    return this.readCommitted(id, (await this.readMetadata(id)).eventIndex, after, limit);
  }
  private async readCommitted(
    id: string,
    index: z.infer<typeof metadataSchema>["eventIndex"],
    after: number,
    limit: number,
    hashEvents = false
  ) {
    let handle;
    try {
      if (index.bytes > MAX_ARTIFACT_BYTES) throw new RunReadError();
      handle = await this.files.open(`${this.directory(id)}/events.ndjson`);
      const { bytes, count, lastSeq, lastT } = index;
      if ((await handle.stat()).size < bytes) throw new RunReadError();
      const digest = hashEvents ? createHash("sha256") : undefined;
      const events: RunEvent[] = [];
      let position = 0,
        pending = Buffer.alloc(0),
        seen = 0,
        seq = 0,
        time = 0,
        more = false;
      while (position < bytes) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, bytes - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        if (!bytesRead) throw new RunReadError();
        position += bytesRead;
        digest?.update(chunk.subarray(0, bytesRead));
        pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
        let newline: number;
        while ((newline = pending.indexOf(10)) >= 0) {
          if (newline > 1024 * 1024) throw new RunReadError();
          const event = runEventSchema.parse(decode(pending.subarray(0, newline)));
          pending = pending.subarray(newline + 1);
          if (event.seq <= seq || event.t < time) throw new RunReadError();
          seen++;
          seq = event.seq;
          time = event.t;
          if (seq > after) {
            if (events.length < limit) events.push(event);
            else more = true;
          }
        }
        if (pending.length > 1024 * 1024) throw new RunReadError();
      }
      if (pending.length || seen !== count || seq !== lastSeq || time !== lastT)
        throw new RunReadError();
      return {
        events,
        ...(digest && { sha256: digest.digest("hex") }),
        nextCursor: more ? events.at(-1)!.seq : null,
      };
    } catch {
      throw new RunReadError();
    } finally {
      await handle?.close();
    }
  }
  async readRun(id: string, verifyReceipt = false) {
    const metadata = await this.readMetadata(id, verifyReceipt);
    // One metadata snapshot defines the committed prefix, even during a live append.
    const { events, sha256 } = await this.readCommitted(
      id,
      metadata.eventIndex,
      0,
      Number.MAX_SAFE_INTEGER,
      verifyReceipt && metadata.shareable
    );
    if (verifyReceipt && metadata.shareable && sha256 !== metadata.scannedFiles?.["events.ndjson"])
      throw new Error("Artifact scan no longer matches run files");
    return {
      ...metadata,
      projection: projectRun(events, {
        exploration: metadata.exploration?.stop,
        verdict: metadata.result?.verdict,
        reason: metadata.result?.reason,
      }),
    };
  }
  async readAcceptance(current: RunMetadata) {
    if (current.resultTrace.status !== "recorded") return [];
    const { batchId, projectId, acceptance } = current.resultTrace.trace;
    if (!acceptance) return [];
    const rows = batchId
      ? (await this.collectRunMetadata()).rows.filter(
          ({ resultTrace }) =>
            resultTrace.status === "recorded" &&
            resultTrace.trace.batchId === batchId &&
            resultTrace.trace.projectId === projectId
        )
      : [current];
    return summarizeAcceptance(
      rows.flatMap(({ run, result, resultTrace }) =>
        resultTrace.status === "recorded" && resultTrace.trace.attemptId === run.id
          ? [
              {
                attemptId: run.id,
                flow: run.flow,
                trace: resultTrace.trace,
                verdict: result?.verdict,
                reason: result?.reason,
              },
            ]
          : []
      )
    ).filter(
      ({ source, revision }) => source === acceptance.source && revision === acceptance.revision
    );
  }
  private async collectRunMetadata() {
    const rows: RunMetadata[] = [];
    const { skipped } = await this.scanRuns((row) => rows.push(row));
    return { rows, skipped };
  }
  /**
   * Visits every readable run once, in no particular order. Use it to total a whole store:
   * each `listRuns` page reads and sorts every run again.
   */
  async scanRuns(visit: (row: RunMetadata) => void): Promise<{ skipped: number }> {
    let entries;
    try {
      const directory = join(await this.files.canonicalRoot(), "runs");
      if (!(await lstat(directory)).isDirectory()) throw new RunReadError();
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (hasCode(error, "ENOENT")) return { skipped: 0 };
      throw new RunReadError();
    }
    let skipped = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(entry.name)) {
        skipped++;
        continue;
      }
      let row: RunMetadata;
      try {
        row = await this.readMetadata(entry.name);
      } catch (error) {
        if (!(error instanceof RunReadError)) throw error;
        skipped++;
        continue;
      }
      visit(row);
    }
    return { skipped };
  }
  async listRuns(options: { limit?: number; cursor?: { startedAt: number; id: string } } = {}) {
    const limit = options.limit ?? 20;
    pageLimit(limit);
    if (options.cursor) {
      this.directory(options.cursor.id);
      if (!Number.isFinite(options.cursor.startedAt) || options.cursor.startedAt < 0)
        throw new Error("Invalid run cursor");
    }
    const { rows, skipped } = await this.collectRunMetadata();
    rows.sort((a, b) => b.run.startedAt - a.run.startedAt || a.run.id.localeCompare(b.run.id));
    const cursor = options.cursor;
    const selected = rows.filter(
      ({ run }) =>
        !cursor ||
        run.startedAt < cursor.startedAt ||
        (run.startedAt === cursor.startedAt && run.id.localeCompare(cursor.id) > 0)
    );
    const runs = selected.slice(0, limit);
    const last = runs.at(-1)?.run;
    return {
      runs,
      skipped,
      nextCursor:
        selected.length > limit && last ? { startedAt: last.startedAt, id: last.id } : null,
    };
  }
}
