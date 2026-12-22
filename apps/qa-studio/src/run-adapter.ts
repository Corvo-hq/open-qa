import { projectSteps, runText as text } from "./run-steps";
import { runFlow } from "./run-flow";
import { inactivityRanges, quietRanges } from "./run-time";
import {
  OWN_CLOCK_NOTE,
  playerClock,
  playerEnd,
  playerTimeline,
  recordingTime,
  replayActions,
  runAlignment,
  typedValue,
  viewTimeline,
  type Alignment,
} from "@corvo/qa-replay";
import { scanView } from "./recording-scan";
import {
  recordingSessions,
  reportedLosses,
  typedTextProven,
  typingWindow,
  type ActionEvent,
} from "./typed-text";
import { errorMarkers, MISSING_LABELS } from "./run-markers";
import { createHash } from "node:crypto";
import {
  FileRunReader,
  findingDraft,
  readHealShot,
  ReplayReader,
  ArtifactReader,
  embeddedAssets,
  assetMime,
  hasCode,
} from "@corvo/qa-inspect/server";
import { formatZoned } from "@/ui/lib/format-time";
import {
  runEventSchema,
  type ReplayIndex,
  type ReplayManifest,
  type RunEvent,
} from "@corvo/qa-engine/protocol";
import type { ReadContext, ReadResult } from "./port";
import type { RunDetail } from "./run-types";
import type { RunProjection } from "@corvo/qa-inspect";
import { readProject } from "./files.mjs";
import { validId, validViewId } from "./urls";
const projectEvent = (e: RunProjection["events"][number]) => ({
  seq: e.seq,
  t: e.t,
  kind: e.kind,
  ...(e.step && { step: text(e.step) }),
  ...("actor" in e && e.actor && { actor: text(e.actor) }),
  ...("text" in e && typeof e.text === "string" && { text: text(e.text) }),
  ...("message" in e && typeof e.message === "string" && { text: text(e.message) }),
});
/**
 * Milliseconds to add to stage time to get run log time for a view's recording. A run measures
 * this and says so in its log; null when it tried and failed. Older logs say nothing: they keep
 * stage-reported events (actions, network) at stage time, while the conductor logs its own copy of
 * record_started when the control response arrives. There, pairing stage-reported events keeps the
 * recording with its actions; the record_started anchors are only a fallback (they include control
 * latency).
 */
export function replayClockOffset(
  runEvents: readonly RunEvent[],
  stageEvents: readonly RunEvent[],
  view: string
): number | null {
  const alignment = runAlignment(runEvents);
  if (alignment.state === "measured") return alignment.offset;
  if (alignment.state !== "legacy") return null;
  const deltas: number[] = [];
  for (const [e, t] of stagePairs(runEvents, stageEvents, view)) {
    deltas.push(e.t - t);
    if (deltas.length >= 32) break;
  }
  if (deltas.length) return Math.min(...deltas);
  const anchor = (rows: readonly RunEvent[]) =>
    rows.find((e) => e.kind === "record_started" && e.view === view);
  const a = anchor(runEvents),
    b = anchor(stageEvents);
  return a && b ? a.t - b.t : null;
}

/**
 * Run log events of a view paired with the stage's own copy, and the stage time of that copy. The
 * stage logs actions and network on the recording's clock, so its times say when an action ran in
 * the recording; the run log can be later.
 */
export function* stagePairs(
  runEvents: readonly RunEvent[],
  stageEvents: readonly RunEvent[],
  view: string
): Generator<[RunEvent, number]> {
  const key = (e: RunEvent) =>
    e.kind === "action"
      ? `${e.kind}:${e.view}:${e.actor}:${e.tool}:${e.ms}:${e.ok}`
      : e.kind === "network"
        ? `${e.kind}:${e.view}:${e.method}:${e.status}:${e.ms}`
        : null;
  // Each recording has its own browser clock, so only this view's events say anything about it.
  const own = (e: RunEvent) => e.by !== "conductor" && "view" in e && e.view === view;
  const pending = new Map<string, number[]>();
  for (const e of stageEvents.filter(own).slice(0, 5000)) {
    const k = key(e);
    if (k) pending.set(k, [...(pending.get(k) ?? []), e.t]);
  }
  for (const e of runEvents) {
    const k = own(e) && key(e);
    const times = k ? pending.get(k) : undefined;
    if (!times?.length) continue;
    const t = times.shift()!;
    // The run log clamps times to stay monotonic, so it can only be later than the stage.
    if (e.t >= t) yield [e, t];
  }
}

/** Run time ranges a view's recording does not cover, from the manifest's segments. */
export function missingRanges(
  view: ReplayManifest["views"][number],
  index: Pick<ReplayIndex, "blocks" | "calibrations">,
  offset: number,
  bounds: { openedAt: number; closedAt: number | null; duration: number }
) {
  const time = (seq: number) => {
    const block =
      index.blocks.find((b) => b.seq.first <= seq && seq <= b.seq.last) ??
      index.blocks.findLast((b) => b.seq.last < seq);
    if (!block) return bounds.openedAt;
    const span = block.seq.last - block.seq.first;
    const u = span > 0 ? Math.min(1, Math.max(0, (seq - block.seq.first) / span)) : 1;
    const at = (edge: "first" | "last") =>
      recordingTime(index, {
        seq: block.seq[edge],
        timestamp: block.timestamp[edge],
        t: block.t[edge],
      });
    return offset + at("first") + (at("last") - at("first")) * u;
  };
  const clamp = (t: number) => Math.min(bounds.duration, Math.max(0, Math.round(t)));
  const ranges: { start: number; end: number; reason: string; label: string }[] = [];
  view.segments.forEach((segment, i) => {
    const first = segment.lastSeq > 0 ? time(segment.firstSeq) : bounds.openedAt;
    const last = segment.lastSeq > 0 ? time(segment.lastSeq) : first;
    const next = view.segments[i + 1];
    for (const reason of segment.missing) {
      const tail =
        reason === "unflushed-tail" || reason === "page-crash" || reason === "recording-failed";
      const start = clamp(tail ? last : first);
      const end = clamp(
        tail
          ? next && next.lastSeq > 0
            ? time(next.firstSeq)
            : (bounds.closedAt ?? last + 3000)
          : last
      );
      ranges.push({
        start,
        end: Math.max(end, start + 1),
        reason,
        label: MISSING_LABELS[reason] ?? "Part of this recording is unavailable",
      });
    }
  });
  return ranges.slice(0, 200);
}

// Recording bytes one detail request may decode to find idle time and typed input. Summaries are
// cached per block, so later requests for the same run read nothing new.
const SCAN_BUDGET_BYTES = 64 * 1024 * 1024;

export class RunAdapter {
  constructor(
    private readonly root: string,
    private readonly projectId: string
  ) {}
  private async authorize(context: ReadContext, runId: string) {
    if (
      context.principal !== "local-owner" ||
      context.projectId !== this.projectId ||
      !validId(runId)
    )
      throw new Error("Run is not accessible");
    if ((await readProject(this.root, false)).projectId !== context.projectId)
      throw new Error("Project changed");
  }
  async draft(context: ReadContext, id: string, query: URLSearchParams) {
    await this.authorize(context, id);
    const format = query.get("format");
    if (format !== "flow" && format !== "pr" && format !== "issue")
      throw new Error("Invalid draft format");
    const index = query.get("finding"),
      step = query.get("step");
    if (Boolean(index) === Boolean(step) || (index && !/^[1-9]\d*$/.test(index)))
      throw new Error("Invalid selection");
    const run = await new FileRunReader(this.root, this.projectId).readRun(id);
    const draft = findingDraft(
      run,
      index ? { finding: Number(index) } : { step: step!, actor: query.get("actor") ?? undefined },
      format,
      { screenshots: query.get("screenshots") === "1" }
    );
    return {
      content: format === "flow" ? draft.body : "# " + draft.markdownTitle + "\n\n" + draft.body,
      filename: format === "flow" ? "regression.flow.yaml" : format + ".md",
    };
  }
  private async stageEvents(id: string) {
    const bytes = await new ArtifactReader(this.root)
      .read(`runs/${id}/stage/events.ndjson`, 4 * 1024 * 1024)
      .catch((error) => {
        if (hasCode(error, "ENOENT")) return Buffer.alloc(0);
        throw error;
      });
    return bytes
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => runEventSchema.parse(JSON.parse(line)));
  }
  /**
   * Reads what the recordings show during idle gaps and around typed input. Idle gaps where a page
   * changed on its own are not played back shortened. Typed text is shown only when it meets every
   * rule in typed-text.ts; the browser shows these labels as they are.
   */
  private async scanRecordings(
    id: string,
    events: readonly RunEvent[],
    replay: ReplayReader,
    manifest: ReplayManifest,
    stageEvents: readonly RunEvent[],
    alignment: Alignment
  ) {
    const visible = new Set<number>();
    // Nobody knows which moments the recordings show, so none is idle and nothing proves a value.
    if (alignment.state === "measuring" || alignment.state === "unavailable")
      return { inactivity: [], visible };
    const gaps = inactivityRanges(events);
    // A stage event logged before the measurement ended counts from its arrival, which can be up
    // to the error earlier than the measured time.
    const lead = alignment.state === "measured" ? alignment.offset - alignment.error : 0;
    const budget = { bytes: SCAN_BUDGET_BYTES };
    const busy: { start: number; end: number }[] = [];
    for (const v of manifest.views) {
      if (!validViewId(v.view)) continue;
      const offset = replayClockOffset(events, stageEvents, v.view) ?? 0;
      const [runActions, stageActions] = [events, stageEvents].map((log) =>
        log.filter((e): e is ActionEvent => e.kind === "action" && e.view === v.view)
      );
      // Typed text is judged on the stage's own record of the action, on the recording's clock.
      const typed = stageActions.filter((e) => typedValue(e) !== null).map(typingWindow);
      if (!gaps.length && !typed.length) continue;
      // A view it cannot read shows nothing, so it neither keeps time nor shows typed text; the
      // other views still count.
      try {
        const { index } = await replay.index(v.view);
        const result = await scanView({
          key: `${this.root}|${id}|${v.view}`,
          index,
          offset,
          gaps,
          typed,
          budget,
          read: (block) => replay.block(v.view, block.path),
        });
        busy.push(...result.busy);
        const { inputs, incomplete } = result.trace;
        const trace = { inputs, incomplete: [...incomplete, ...reportedLosses(v, index)] };
        const sessions = recordingSessions(v.view, index, stageEvents);
        for (const action of runActions)
          if (
            typedValue(action) !== null &&
            typedTextProven({ action, runActions, stageActions, lead, sessions, trace })
          )
            visible.add(action.seq);
      } catch {
        /* Reported when the view is opened. */
      }
    }
    return { inactivity: quietRanges(gaps, busy), visible };
  }
  async detail(context: ReadContext, id: string): Promise<ReadResult<RunDetail>> {
    await this.authorize(context, id);
    const metadata = {
      schemaVersion: 1,
      source: "local",
      capturedAt: new Date().toISOString(),
    } as const;
    try {
      const reader = new FileRunReader(this.root, this.projectId);
      const stored = await reader.readRun(id);
      const {
        run,
        target,
        result,
        projection: p,
        executionSnapshot,
        classificationHistory,
      } = stored;
      const classification = classificationHistory.classification;
      const acceptance = (await reader.readAcceptance(stored)).map((suite) => ({
        ...suite,
        criteria: suite.criteria.map((criterion) => ({
          ...criterion,
          unexecutedFlows: criterion.unexecutedFlows.map(text),
          attempts: criterion.attempts.map((attempt) => ({
            ...attempt,
            flow: text(attempt.flow),
            owner: attempt.owner === null ? null : text(attempt.owner),
            reason: attempt.reason === null ? null : text(attempt.reason),
          })),
        })),
      }));
      const config = await readProject(this.root, false);
      const timeZone =
        executionSnapshot.status === "recorded"
          ? executionSnapshot.snapshot.timeZone.value
          : config.timeZone;
      formatZoned(0, { timeZone });
      const flow = stored.exploration
        ? null
        : await runFlow(this.root, run.flow, executionSnapshot).catch(() => null);
      const findingActions = new Map(
        stored.exploration
          ? p.events.flatMap((event) =>
              event.kind === "action" && event.tool === "report_finding"
                ? [[event.seq, event] as const]
                : []
            )
          : []
      );
      // Without a readable recording there is nothing to show, so nothing to verify.
      let scanned = { inactivity: inactivityRanges(p.events), visible: new Set<number>() };
      const alignment = runAlignment(p.events);
      let clock = playerClock(alignment, false);
      let duration = p.duration;
      let recordings: RunDetail["recordings"] = [];
      let recording: RunDetail["recording"];
      try {
        const replay = new ReplayReader(this.root, `runs/${id}/stage/`);
        const manifest = await replay.manifest();
        const stageEvents = manifest ? await this.stageEvents(id).catch(() => []) : [];
        if (manifest)
          scanned = await this.scanRecordings(
            id,
            p.events,
            replay,
            manifest,
            stageEvents,
            alignment
          ).catch(() => scanned);
        const views = (manifest?.views ?? []).filter((v) => validViewId(v.view));
        clock = playerClock(alignment, views.length > 0);
        // An old log's times stay as they are, so its recordings are not read for them.
        const indexes = new Map<string, ReplayIndex>();
        if (alignment.state !== "legacy")
          for (const read of await Promise.all(
            views.map((v) => replay.index(v.view).catch(() => null))
          ))
            if (read) indexes.set(read.view.view, read.index);
        duration = playerEnd(clock, p.duration, [...indexes.values()]);
        recordings = [];
        for (const v of views) {
          const timeline = playerTimeline(
            viewTimeline(p.events, v.view),
            clock,
            indexes.get(v.view) ?? null
          );
          let missing: NonNullable<RunDetail["recordings"][number]["missing"]> = [];
          if (v.segments.some((s) => s.missing.length))
            try {
              const { index } = await replay.index(v.view);
              missing = missingRanges(
                v,
                index,
                replayClockOffset(p.events, stageEvents, v.view) ?? 0,
                { ...timeline, duration: duration ?? 0 }
              );
            } catch {
              /* The recording itself reports the damaged view when it is opened. */
            }
          recordings.push({
            state: "available" as const,
            view: v.view,
            label: text(v.view),
            actor: timeline.actor,
            interval: { openedAt: timeline.openedAt, closedAt: timeline.closedAt },
            type: timeline.type ?? "Not recorded",
            warning: v.segments.some((s) => s.missing.length)
              ? "Parts of this recording are unavailable."
              : null,
            ...(missing.length && { missing }),
          });
        }
        const view = manifest?.views[0];
        recording =
          view && validViewId(view.view)
            ? {
                state: "available",
                view: view.view,
                label: text(view.view),
                warning: view.segments.some((s) => s.missing.length)
                  ? "Parts of this recording are unavailable."
                  : null,
              }
            : { state: "missing", view: null, label: "Browser", warning: null };
      } catch {
        recording = { state: "unavailable", view: null, label: "Browser", warning: null };
      }
      return {
        ...metadata,
        completeness: recording.state === "unavailable" ? "partial" : "complete",
        kind: "success",
        data: {
          id,
          title: text(run.flow),
          findings: stored.findings.flatMap((f, i) =>
            f
              ? [
                  {
                    index: i + 1,
                    description: f.title
                      ? text(f.title) + ". " + text(f.description)
                      : text(f.description),
                  },
                ]
              : []
          ),
          ...(acceptance.length > 0 && { acceptance }),
          testCase: flow
            ? {
                name: text(flow.summary.name),
                story: text(flow.summary.story),
                revision: flow.summary.revision,
                prerequisites: flow.summary.prerequisites.map(text),
                actors: flow.summary.actors.map(text),
              }
            : null,
          startedAt: run.startedAt,
          timeZone,
          status: p.status,
          ...(stored.exploration && {
            exploration: {
              stop: stored.exploration.stop,
              findings: stored.findings.flatMap((f) => {
                if (!f?.replay) return [];
                const seq = f.eventSeqs.at(-1)!;
                const action = findingActions.get(seq);
                return [
                  {
                    seq,
                    title: text(f.title ?? f.description),
                    category: f.category,
                    severity: f.severity,
                    reproductionSteps: (f.reproductionSteps ?? []).map(text),
                    expected: text(f.expected ?? ""),
                    description: text(f.description),
                    replay: f.replay,
                    view: f.replay.view,
                    hasShot: f.shots.length > 0,
                    shotMasked: action?.shot === f.shots[0] ? action?.shotMasked : undefined,
                  },
                ];
              }),
            },
          }),
          reason: p.reason ? text(p.reason) : null,
          ...(classification && {
            classification: {
              category: classification.category,
              taxonomy: classification.taxonomy,
              status: classificationHistory.status,
              reason: text(classification.reason),
            },
          }),
          target,
          runDuration: stored.exploration
            ? Math.max(0, stored.exploration.finishedAt - run.startedAt)
            : result && result.finishedAt >= run.startedAt
              ? result.finishedAt - run.startedAt
              : null,
          clock,
          duration,
          initialTime: clock.basis === "recording" ? 0 : p.initialTime,
          inactivity: scanned.inactivity,
          actions: replayActions(p.events, text, scanned.visible),
          narration: p.events
            .flatMap((e) =>
              e.kind === "agent_text" && e.text.trim() && clock.basis === "run"
                ? [
                    {
                      t: e.t,
                      text: [...text(e.text)].slice(0, 400).join(""),
                      ...(e.actor && { actor: text(e.actor) }),
                      ...(e.step && { step: text(e.step) }),
                    },
                  ]
                : []
            )
            .slice(0, 2000),
          markers: clock.basis === "recording" ? [] : errorMarkers(p.events),
          steps: projectSteps(
            p,
            flow?.plan.lanes.flatMap((lane) => lane.steps)
          ),
          runtime: p.runtime ? text(p.runtime) : null,
          modelAccess: p.modelAccess,
          heals: p.heals.map(({ beforeShot, shot, ...heal }) => ({
            ...heal,
            step: text(heal.step),
            actor: text(heal.actor),
            ...(heal.view ? { view: text(heal.view) } : {}),
            runtime: heal.runtime ? text(heal.runtime) : null,
            model: heal.model ? text(heal.model) : null,
            before: !!beforeShot,
            after: !!shot,
          })),
          usage: p.usage,
          usageBreakdown: p.usageBreakdown,
          events: p.events.slice(0, 200).map(projectEvent),
          nextEvent: p.events.length > 200 ? p.events[199].seq : null,
          recording,
          recordings,
        },
      };
    } catch {
      return { ...metadata, completeness: "partial", kind: "error", code: "unavailable" };
    }
  }
  async shot(context: ReadContext, id: string, seq: string | null, side: string | null) {
    await this.authorize(context, id);
    if (!seq || !/^\d{1,12}$/.test(seq) || (side !== "before" && side !== "after"))
      throw new Error("Screenshot unavailable");
    const { projection, findings } = await new FileRunReader(this.root).readRun(id);
    const finding =
      side === "after" && findings.find((f) => f?.replay && f.eventSeqs.at(-1) === Number(seq));
    if (finding && finding.shots[0]) return readHealShot(this.root, id, finding.shots[0]);
    const heal = projection.heals.find((h) => h.seq === Number(seq));
    const action = heal
      ? undefined
      : projection.events.find((e) => e.seq === Number(seq) && e.kind === "action");
    const shots = heal ?? (action?.kind === "action" ? action : undefined);
    const path = side === "before" ? shots?.beforeShot : shots?.shot;
    if (!path) throw new Error("Screenshot unavailable");
    return readHealShot(this.root, id, path);
  }
  async report(context: ReadContext, id: string) {
    await this.authorize(context, id);
    await new FileRunReader(this.root).readMetadata(id);
    return new ArtifactReader(this.root).read(`runs/${id}/report.html`);
  }
  async streamPage(context: ReadContext, id: string, cursor: string | null) {
    await this.authorize(context, id);
    const reader = new FileRunReader(this.root);
    const { eventIndex, result, exploration } = await reader.readMetadata(id);
    let after = cursor === null ? 0 : Number(cursor);
    const frames: string[] = [];
    const frame = (type: string, value: object, seq: number) =>
      frames.push(
        `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ runId: id, ...value })}\n\n`
      );
    if ((cursor !== null && !/^\d{1,12}$/.test(cursor)) || after > eventIndex.lastSeq) {
      after = eventIndex.lastSeq;
      frame("snapshot", {}, after);
    }
    if (after < eventIndex.lastSeq) {
      const page = await reader.readEvents(id, { afterSeq: after, limit: 64 });
      for (const e of page.events) {
        if (e.seq !== after + 1) frame("snapshot", {}, e.seq - 1);
        frame("committed", { kind: e.kind, t: e.t }, e.seq);
        after = e.seq;
      }
    }
    frame(
      "state",
      {
        finished: Boolean(result || exploration) && after >= eventIndex.lastSeq,
        more: after < eventIndex.lastSeq,
      },
      after
    );
    return frames.join("");
  }
  async events(context: ReadContext, id: string, after: string | null) {
    await this.authorize(context, id);
    if (!after || !/^\d{1,12}$/.test(after)) throw new Error("Invalid event cursor");
    const page = await new FileRunReader(this.root).readEvents(id, {
      afterSeq: Number(after),
      limit: 200,
    });
    return {
      schemaVersion: 1,
      source: "local",
      capturedAt: new Date().toISOString(),
      events: page.events.map(projectEvent),
      nextEvent: page.nextCursor,
    };
  }
  async replay(
    context: ReadContext,
    id: string,
    kind: string,
    query: URLSearchParams
  ): Promise<unknown> {
    await this.authorize(context, id);
    const run = await new FileRunReader(this.root).readRun(id);
    const reader = new ReplayReader(this.root, `runs/${id}/stage/`);
    const viewId = query.get("view");
    const selected = (await reader.manifest())?.views.find((v) => v.view === viewId);
    if (!selected || !viewId || !validViewId(viewId)) throw new Error("Recording unavailable");
    const { view, index } = await reader.index(viewId);
    if (kind === "index") {
      const { events } = run.projection;
      const alignment = runAlignment(events);
      // Only logs from before the measurement need the stage's own to find the offset.
      const old = alignment.state === "legacy";
      const offset = replayClockOffset(events, old ? await this.stageEvents(id) : [], viewId);
      return {
        index,
        viewport: view.viewport,
        timeline: playerTimeline(viewTimeline(events, viewId), playerClock(alignment, true), index),
        offset: offset ?? 0,
        warning:
          offset !== null ? null : old ? "Clock anchor missing. Using stage time." : OWN_CLOCK_NOTE,
      };
    }
    if (kind === "block") {
      const number = query.get("id") ?? "";
      if (!/^\d{1,6}$/.test(number)) throw new Error("Recording unavailable");
      const block = index.blocks[Number(number)];
      if (!block) throw new Error("Recording unavailable");
      if (block.rawBytes > 32 * 1024 * 1024) throw new Error("Recording too large");
      const rows = await reader.block(viewId, block.path);
      const assets = await reader.assets(),
        files = new Map<string, Buffer>();
      let total = 0;
      for (const asset of Object.values(assets)) {
        if (files.has(asset.hash) || !assetMime.test(asset.mime)) continue;
        total += asset.bytes;
        if (total > 8 * 1024 * 1024) throw new Error("Recording resources too large");
        const bytes = await new ArtifactReader(this.root).read(
          `runs/${id}/stage/assets/${asset.hash}`,
          8 * 1024 * 1024
        );
        if (
          bytes.length !== asset.bytes ||
          createHash("sha256").update(bytes).digest("hex") !== asset.hash
        )
          throw new Error("Resource unavailable");
        files.set(asset.hash, bytes);
      }
      const embedded = embeddedAssets(assets, files);
      const checkpoint = index.checkpoints.findLast(
        (p) => index.blocks.findIndex((b) => b.path === p.meta.block) <= Number(number)
      );
      const metaBlock = checkpoint && index.blocks.find((b) => b.path === checkpoint.meta.block);
      if (metaBlock && metaBlock.rawBytes > 32 * 1024 * 1024)
        throw new Error("Recording too large");
      const metadataRows =
        metaBlock && metaBlock.path !== block.path
          ? await reader.block(viewId, metaBlock.path)
          : rows;
      const meta = metadataRows.find((r) => r.event.type === 4)?.event.data;
      let base =
        meta && typeof meta === "object" && !Array.isArray(meta) && typeof meta.href === "string"
          ? meta.href
          : undefined;
      for (const row of rows) {
        if (
          row.event.type === 4 &&
          row.event.data &&
          typeof row.event.data === "object" &&
          !Array.isArray(row.event.data) &&
          typeof row.event.data.href === "string"
        )
          base = row.event.data.href;
        row.event = embedded.rewrite(row.event, base);
      }
      return { rows, resources: embedded.resources };
    }
    throw new Error("Recording unavailable");
  }
}
