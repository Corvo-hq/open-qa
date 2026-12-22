import { classifierAuditUpdate } from "../attempt-audit";
import { open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { artifactScanSchema, type ArtifactScan } from "../artifact-scan";
import {
  withExecutionObservation,
  withModelBudget,
  withExecutionBrowserViews,
  type CreateRun,
  ClassificationRegistryError,
  readExecutionSnapshot,
  loadClassificationRegistry,
  type FinishRun,
  type ModelBudgetSummary,
  type ProjectClassificationRegistry,
  type RunStore,
} from "@corvo/qa-engine";
import {
  classificationRecordSchema,
  classificationSchema,
  classificationLabelSchema,
  type Classification,
  type ClassificationCorrection,
  findingSchema,
  explorationSchema,
  type Exploration,
  jsonObjectSchema,
  millisecondsSchema,
  runEventSchema,
  verdictSchema,
  runUsageSchema,
  withResultDetails,
  type RunEvent,
} from "@corvo/qa-engine/protocol";
import {
  assertRegularFile,
  assertDirectory,
  atomicWrite,
  ensureDirectory,
  hasCode,
  noFollowRead,
  noFollowWrite,
  runDirectory,
  withRunLock,
} from "./local-files.ts";
import { assertNewRunMetadata } from "./run-metadata";
import { classificationCorrection, validateClassificationWrite } from "./classification-write";

const runSchema = z.strictObject({
  classification: classificationSchema.nullable().default(null),
  classificationLabels: z.array(classificationLabelSchema).default([]),
  exploration: explorationSchema.optional(),
  findings: z.array(findingSchema).default([]),
  run: z.strictObject({
    id: z.string(),
    flow: z.string(),
    startedAt: millisecondsSchema,
    metadata: jsonObjectSchema.optional(),
  }),
  eventIndex: z.strictObject({
    bytes: z.number().int().nonnegative(),
    count: z.number().int().nonnegative(),
    lastSeq: z.number().int().nonnegative(),
    lastT: millisecondsSchema,
  }),
  result: z
    .strictObject({
      usage: runUsageSchema.optional(),
      errorReason: z.literal("budget").optional(),
      verdict: verdictSchema,
      finishedAt: millisecondsSchema,
      reason: z.string().optional(),
    })
    .optional(),
});
export type FileRun = z.infer<typeof runSchema>;

export class FileRunStore implements RunStore {
  private readonly qaRoot: string;
  constructor(
    qaRoot = ".qa",
    private scope?: ProjectClassificationRegistry
  ) {
    this.qaRoot = resolve(qaRoot);
  }

  get classificationScope(): ProjectClassificationRegistry {
    return (this.scope ??= loadClassificationRegistry().forProject("local"));
  }

  async createRun(run: CreateRun): Promise<void> {
    assertNewRunMetadata(run.metadata);
    const directory = runDirectory(this.qaRoot, run.id);
    await withRunLock(this.qaRoot, run.id, async () => {
      if (await this.getRun(run.id)) throw new Error(`Run already exists: ${run.id}`);
      await this.ensureRunDirectory(run.id);
      const stored = runSchema.parse({
        run,
        eventIndex: { bytes: 0, count: 0, lastSeq: 0, lastT: 0 },
      });
      await atomicWrite(join(directory, "events.ndjson"), "");
      await this.save(run.id, stored);
    });
  }

  async appendEvents(runId: string, events: readonly RunEvent[]): Promise<void> {
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      if (stored.result || stored.exploration) throw new Error(`Run is finished: ${runId}`);
      let { lastSeq, lastT } = stored.eventIndex;
      const validated = events.map((event) => runEventSchema.parse(event));
      for (const event of validated) {
        if (event.seq <= lastSeq) throw new Error("Event sequence must increase");
        if (event.t < lastT) throw new Error("Event time must not decrease");
        lastSeq = event.seq;
        lastT = event.t;
      }
      if (!validated.length) return;
      const data = Buffer.from(validated.map((event) => JSON.stringify(event) + "\n").join(""));
      const handle = await open(
        join(runDirectory(this.qaRoot, runId), "events.ndjson"),
        noFollowWrite,
        0o600
      );
      try {
        if ((await handle.stat()).size < stored.eventIndex.bytes)
          throw new Error("Run event log is truncated");
        // run.json is the commit point. A crashed append can only leave an uncommitted tail.
        await handle.truncate(stored.eventIndex.bytes);
        let offset = 0;
        while (offset < data.length) {
          const { bytesWritten } = await handle.write(
            data,
            offset,
            data.length - offset,
            stored.eventIndex.bytes + offset
          );
          if (!bytesWritten) throw new Error("Could not append run events");
          offset += bytesWritten;
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      stored.eventIndex = {
        bytes: stored.eventIndex.bytes + data.length,
        count: stored.eventIndex.count + validated.length,
        lastSeq,
        lastT,
      };
      await this.save(runId, stored);
    });
  }

  async finishExploration(runId: string, exploration: Exploration, findings: FileRun["findings"]) {
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      if (stored.result || stored.exploration) throw new Error(`Run is finished: ${runId}`);
      await this.save(runId, {
        ...stored,
        exploration: explorationSchema.parse(exploration),
        findings: z.array(findingSchema).parse(findings),
      });
    });
  }

  async finishRun(runId: string, result: FinishRun): Promise<void> {
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      if (stored.result || stored.exploration) throw new Error(`Run is finished: ${runId}`);
      const {
        executionObservation,
        browserViews,
        findings = [],
        outcome: resultOutcome,
        evidence,
        attemptAudit,
        ...outcome
      } = result;
      if (executionObservation)
        stored.run.metadata = withExecutionObservation(stored.run.metadata, executionObservation);
      stored.run.metadata = withResultDetails(
        withExecutionBrowserViews(stored.run.metadata, browserViews),
        {
          engineResult: {
            verdict: outcome.verdict,
            reason: outcome.reason ?? null,
            finishedAt: outcome.finishedAt,
          },
          ...(resultOutcome && { outcome: resultOutcome }),
          ...(evidence && { evidence }),
        }
      );
      if (attemptAudit) stored.run.metadata = { ...stored.run.metadata, attemptAudit };
      await this.save(runId, runSchema.parse({ ...stored, result: outcome, findings }));
    });
  }

  async recordBudget(runId: string, summary: ModelBudgetSummary) {
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      stored.run.metadata = { ...stored.run.metadata, modelBudget: { ...summary } };
      if (stored.result && summary.blockedRequests > 0) stored.result.errorReason = "budget";
      if (stored.result?.usage) stored.result.usage = withModelBudget(stored.result.usage, summary);
      await this.save(runId, stored);
    });
  }

  async recordClassifierUsage(
    runId: string,
    samples: Parameters<NonNullable<RunStore["recordClassifierUsage"]>>[1]
  ) {
    if (!samples.length) return;
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      if (!stored.result) throw new Error("Classifier usage requires a finished attempt");
      const updated = classifierAuditUpdate(stored.run.metadata, stored.result.usage, samples);
      if (!updated) return;
      await this.save(
        runId,
        runSchema.parse({
          ...stored,
          run: { ...stored.run, metadata: updated.metadata },
          result: { ...stored.result, usage: updated.usage },
        })
      );
    });
  }

  async getRun(runId: string): Promise<FileRun | undefined> {
    const directory = runDirectory(this.qaRoot, runId);
    try {
      await assertDirectory(this.qaRoot);
      await assertDirectory(join(this.qaRoot, "runs"));
      await assertDirectory(directory);
      const file = join(directory, "run.json");
      await assertRegularFile(file);
      const handle = await open(file, noFollowRead);
      let stored: FileRun;
      try {
        stored = runSchema.parse(JSON.parse(await handle.readFile("utf8")));
      } finally {
        await handle.close();
      }
      if (stored.run.id !== runId)
        throw new SyntaxError("Run metadata does not match its directory");
      return stored;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    }
  }

  async getClassification(runId: string) {
    const stored = await this.getRun(runId);
    return stored
      ? classificationRecordSchema.parse({
          classification: stored.classification,
          labels: stored.classificationLabels,
        })
      : undefined;
  }
  assertClassificationProject(stored: FileRun) {
    const snapshot = readExecutionSnapshot(stored.run.metadata?.executionSnapshot);
    const project =
      snapshot.status === "recorded"
        ? snapshot.snapshot.projectId
        : stored.classification?.taxonomy?.project;
    if (project && project !== this.classificationScope.project)
      throw new ClassificationRegistryError("Classification project does not match the run");
  }
  async saveClassification(runId: string, value: Classification): Promise<void> {
    const classification = validateClassificationWrite(this.classificationScope, value);
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      this.assertClassificationProject(stored);
      if (!["failed", "error"].includes(stored.result?.verdict ?? ""))
        throw new Error("Only failed/error runs can be classified");
      if (stored.classificationLabels.length) return;
      stored.classification = classification;
      await this.save(runId, stored);
    });
  }
  async labelClassification(runId: string, input: ClassificationCorrection) {
    return withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      this.assertClassificationProject(stored);
      if (!["failed", "error"].includes(stored.result?.verdict ?? ""))
        throw new Error("Only failed/error runs can be classified");
      const { label, classification } = classificationCorrection(
        this.classificationScope,
        input,
        stored.classification?.source === "human"
          ? (stored.classificationLabels[0]?.predicted ?? null)
          : stored.classification
      );
      stored.classificationLabels.push(label);
      stored.classification = classification;
      await this.save(runId, stored);
      return { classification: stored.classification, labels: stored.classificationLabels };
    });
  }

  async recordQuarantine(
    runId: string,
    quarantined: boolean,
    overdueSince?: number
  ): Promise<void> {
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      if (!stored.result) throw new Error("Quarantine status requires a finished run");
      const previous = stored.run.metadata?.flowQuarantined;
      if (previous === quarantined) return;
      if (previous !== undefined) throw new Error("Conflicting immutable quarantine status");
      stored.run.metadata = {
        ...stored.run.metadata,
        flowQuarantined: quarantined,
        ...(overdueSince !== undefined && { flowQuarantineOverdueSince: overdueSince }),
      };
      await this.save(runId, stored);
    });
  }

  async recordArtifactScan(runId: string, scan: ArtifactScan): Promise<void> {
    await withRunLock(this.qaRoot, runId, async () => {
      const stored = await this.requireRun(runId);
      stored.run.metadata = {
        ...stored.run.metadata,
        artifactScan: artifactScanSchema.parse(scan),
      };
      await this.save(runId, stored);
    });
  }

  async readEvents(runId: string, afterSeq = 0): Promise<RunEvent[]> {
    const stored = await this.requireRun(runId);
    const handle = await open(
      join(runDirectory(this.qaRoot, runId), "events.ndjson"),
      noFollowRead
    );
    try {
      const data = Buffer.alloc(stored.eventIndex.bytes);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw new Error("Run event log is truncated");
        offset += bytesRead;
      }
      const events = data
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => runEventSchema.parse(JSON.parse(line)));
      if (events.length !== stored.eventIndex.count)
        throw new Error("Run event index does not match the log");
      return events.filter((event) => event.seq > afterSeq);
    } finally {
      await handle.close();
    }
  }

  async recentUsage(flow: string) {
    return (await this.listRuns(Number.MAX_SAFE_INTEGER))
      .filter(
        (item) =>
          item.run.flow === flow && item.result?.usage && item.result.errorReason !== "budget"
      )
      .slice(0, 5)
      .map((item) => item.result!.usage!);
  }

  async listRuns(limit = 20): Promise<FileRun[]> {
    if (!Number.isInteger(limit) || limit < 0)
      throw new Error("Run limit must be a nonnegative integer");
    let entries;
    try {
      await assertDirectory(this.qaRoot);
      await assertDirectory(join(this.qaRoot, "runs"));
      entries = await readdir(join(this.qaRoot, "runs"), { withFileTypes: true });
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
    const runs: FileRun[] = [];
    let skipped = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(entry.name)) continue;
      try {
        const stored = await this.getRun(entry.name);
        if (stored) runs.push(stored);
      } catch (error) {
        // One corrupt record must not hide otherwise readable runs; I/O failures still surface.
        if (!(error instanceof SyntaxError) && !(error instanceof z.ZodError)) throw error;
        skipped++;
      }
    }
    if (skipped > 0)
      process.stderr.write(
        `Skipped ${skipped} unreadable run record(s). Convert legacy metadata or repair invalid records before listing runs.\n`
      );
    return runs
      .sort((a, b) => b.run.startedAt - a.run.startedAt || a.run.id.localeCompare(b.run.id))
      .slice(0, limit);
  }

  private async ensureRunDirectory(runId: string): Promise<void> {
    await ensureDirectory(this.qaRoot);
    await ensureDirectory(join(this.qaRoot, "runs"));
    await ensureDirectory(runDirectory(this.qaRoot, runId));
  }
  private async requireRun(runId: string): Promise<FileRun> {
    const stored = await this.getRun(runId);
    if (!stored) throw new Error(`Unknown run: ${runId}`);
    return stored;
  }
  private save(runId: string, stored: FileRun): Promise<void> {
    return atomicWrite(
      join(runDirectory(this.qaRoot, runId), "run.json"),
      JSON.stringify(stored) + "\n"
    );
  }
}
