import { createHash } from "node:crypto";
import {
  jsonObjectSchema,
  readExecutionSnapshot,
  readResultTrace,
  runEventSchema,
  runUsageSchema,
  type RunEvent,
} from "@corvo/qa-engine/protocol";
import {
  ownClockReason,
  playerClock,
  playerEnd,
  playerTimeline,
  runAlignment,
  viewTimeline,
  type ReplayBundle,
} from "@corvo/qa-replay";
import {
  readHealShot,
  readClassificationHistory,
  type ClassificationHistory,
  FileRunReader,
  ReplayReader,
  hasCode,
  ArtifactReader,
} from "@corvo/qa-inspect/server";
import type { ReportAssets } from "./resource-table";
import { assetMime, embeddedAssets } from "./assets";
import { loadConfig } from "../flow-loader";
import { projectAttemptAudit } from "../attempt-audit";
import { readJudgeReviews } from "../judge-review-store";
import { FileTrialAudit } from "../adapters/file-trial-audit";
import { summarizeTrial } from "../trial-audit";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function lines(bytes: Buffer) {
  return bytes
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);
}

export async function loadReport(root: string, runId: string, projectId?: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId)) throw new Error("Invalid run ID");
  const project = projectId ?? (await loadConfig(root).catch(() => undefined))?.projectId;
  const reader = new FileRunReader(root, project);
  const artifacts = new ArtifactReader(root);
  const file = (directory: string, path: string, maxBytes?: number) =>
    artifacts.read(`${directory}/${path}`, maxBytes);
  const directory = `runs/${runId}`;
  let events: RunEvent[];
  let committed = false;
  let result: { verdict: string; reason?: string } | null = null;
  let executionSnapshot = readExecutionSnapshot(undefined);
  let classificationHistory: ClassificationHistory | undefined;
  let attemptAudit: ReturnType<typeof projectAttemptAudit> = null;
  let trial: ReturnType<typeof summarizeTrial> | undefined;
  let quarantined: boolean | null = null;
  let quarantineOverdueSince: number | null = null;
  try {
    const metadata: unknown = JSON.parse(
      (await file(directory, "run.json", 1024 * 1024)).toString("utf8")
    );
    const run =
      metadata && typeof metadata === "object" && "run" in metadata ? metadata.run : undefined;
    const values = run && typeof run === "object" && "metadata" in run ? run.metadata : undefined;
    const parsed = jsonObjectSchema.safeParse(values);
    if (parsed.success) {
      const trace = readResultTrace(parsed.data.resultTrace);
      const scope = trace.status === "recorded" ? trace.trace.projectId : project;
      const outcome =
        metadata && typeof metadata === "object" && "result" in metadata ? metadata.result : null;
      const usage = runUsageSchema.safeParse(
        outcome && typeof outcome === "object" && "usage" in outcome ? outcome.usage : undefined
      );
      attemptAudit = projectAttemptAudit(
        parsed.data,
        usage.data,
        scope ? await readJudgeReviews(root, undefined, scope, runId) : []
      );
      if (typeof parsed.data.flowQuarantined === "boolean")
        quarantined = parsed.data.flowQuarantined;
      if (typeof parsed.data.flowQuarantineOverdueSince === "number")
        quarantineOverdueSince = parsed.data.flowQuarantineOverdueSince;
      if (trace.status === "recorded" && trace.trace.trial) {
        const history = await new FileTrialAudit(root, trace.trace.projectId).get(
          trace.trace.trial.groupId
        );
        if (history) trial = summarizeTrial(history);
      }
    }
    if (metadata && typeof metadata === "object" && "eventIndex" in metadata) {
      committed = true;
    }
    executionSnapshot = readExecutionSnapshot(
      values && typeof values === "object" && "executionSnapshot" in values
        ? values.executionSnapshot
        : undefined
    );
    if (!committed && metadata && typeof metadata === "object" && "classification" in metadata)
      classificationHistory = readClassificationHistory(
        metadata.classification,
        "classificationLabels" in metadata ? metadata.classificationLabels : undefined,
        executionSnapshot.status === "recorded" ? executionSnapshot.snapshot.projectId : project
      );
  } catch (error) {
    // Parser errors can contain credentials from a malformed snapshot.
    // eslint-disable-next-line preserve-caught-error -- Do not expose untrusted snapshot contents in error causes.
    if (!hasCode(error, "ENOENT")) throw new Error("Could not read execution snapshot");
  }
  if (committed) {
    const stored = await reader.readRun(runId);
    events = stored.projection.events;
    result = stored.result;
    classificationHistory = stored.classificationHistory;
  } else {
    try {
      events = lines(await file(directory, "events.ndjson")).map((row) =>
        runEventSchema.parse(row)
      );
    } catch {
      throw new Error("Could not read QA run events");
    }
  }
  let resources: ReportAssets = {};
  const alignment = runAlignment(events);
  const runDuration = events.at(-1)?.t ?? null;
  const replay: ReplayBundle = {
    manifest: null,
    views: [],
    warnings: [],
    clock: playerClock(alignment, false),
    duration: runDuration,
  };
  const stage = `${directory}/stage`;
  const healShots: Record<string, string> = {};
  let shotBytes = 0;
  for (const event of events) {
    if (event.kind !== "heal_result") continue;
    for (const path of [event.beforeShot, event.shot]) {
      if (!path || healShots[path]) continue;
      if (!/^shots\/[a-zA-Z0-9_-]+\.png$/.test(path)) continue;
      try {
        const bytes = await readHealShot(root, runId, path);
        if (shotBytes + bytes.length > 32 * 1024 * 1024) throw new Error("Invalid screenshot");
        shotBytes += bytes.length;
        healShots[path] = `data:image/png;base64,${bytes.toString("base64")}`;
      } catch {
        replay.warnings.push("Self-heal screenshot unavailable.");
      }
    }
  }
  const replayReader = new ReplayReader(root, `runs/${runId}/stage/`);
  const manifest = await replayReader.manifest();
  if (!manifest) {
    replay.warnings.push("No replay was recorded for this run.");
    return {
      events,
      replay,
      resources,
      healShots,
      executionSnapshot,
      classificationHistory,
      result,
      attemptAudit,
      trial,
      quarantined,
      quarantineOverdueSince,
    };
  }
  replay.manifest = manifest;
  replay.warnings.push(...manifest.warnings);
  const assets = await replayReader.assets();
  const files = new Map<string, Buffer>();
  for (const asset of Object.values(assets)) {
    if (!assetMime.test(asset.mime)) throw new Error("Unsupported replay asset type");
    const bytes = files.get(asset.hash) ?? (await file(stage, `assets/${asset.hash}`));
    if (bytes.length !== asset.bytes || hash(bytes) !== asset.hash)
      throw new Error("Replay asset integrity check failed");
    files.set(asset.hash, bytes);
  }
  const embedded = embeddedAssets(assets, files);
  resources = embedded.resources;
  // Only logs from before the measurement need the stage's own, to find record_started in both.
  let stageEvents: RunEvent[] = [];
  try {
    if (alignment.state === "legacy")
      stageEvents = lines(await file(stage, "events.ndjson")).map((row) =>
        runEventSchema.parse(row)
      );
  } catch {
    throw new Error("Could not read replay events");
  }
  for (const view of manifest.views) {
    try {
      if (!/^views\/[^/]+\/index\.json$/.test(view.index))
        throw new Error("Invalid replay index path");
      const { index } = await replayReader.index(view.view);
      if (index.view !== view.view) throw new Error("Replay view does not match index");
      let offset = 0;
      if (alignment.state === "measured") offset = alignment.offset;
      else if (alignment.state === "legacy") {
        const anchor = (rows: RunEvent[]) =>
          rows.find((event) => event.kind === "record_started" && event.view === view.view);
        const runAnchor = anchor(events),
          stageAnchor = anchor(stageEvents);
        if (runAnchor && stageAnchor) offset = runAnchor.t - stageAnchor.t;
        else replay.warnings.push(`Clock anchor missing for ${view.view}; using stage time.`);
      }
      const blocks: (typeof replay.views)[number]["blocks"] = {};
      let base: string | undefined;
      for (const block of index.blocks) {
        if (!/^\d+\.ndjson\.gz$/.test(block.path)) throw new Error("Invalid replay block path");
        blocks[block.path] = (await replayReader.block(view.view, block.path)).map((row) => {
          if (
            row.event.type === 4 &&
            row.event.data &&
            typeof row.event.data === "object" &&
            "href" in row.event.data &&
            typeof row.event.data.href === "string"
          )
            base = row.event.data.href;
          return { ...row, event: embedded.rewrite(row.event, base) };
        });
      }
      replay.views.push({
        index,
        blocks,
        offset,
        viewport: view.viewport,
        timeline: playerTimeline(
          viewTimeline(events, view.view),
          playerClock(alignment, true),
          index
        ),
      });
      for (const segment of view.segments)
        if (segment.missing.length)
          replay.warnings.push(`${view.view}: ${segment.missing.join(", ")}`);
    } catch {
      replay.warnings.push(`${view.view}: Recording unavailable.`);
    }
  }
  replay.clock = playerClock(alignment, replay.views.length > 0);
  const indexes = replay.views.map((view) => view.index);
  replay.duration = playerEnd(replay.clock, runDuration, indexes);
  const reason = ownClockReason(replay.clock);
  if (reason) replay.warnings.unshift(reason);
  return {
    events,
    replay,
    resources,
    healShots,
    executionSnapshot,
    classificationHistory,
    result,
    attemptAudit,
    trial,
    quarantined,
    quarantineOverdueSince,
  };
}
