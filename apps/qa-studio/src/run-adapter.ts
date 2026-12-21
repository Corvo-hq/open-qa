import { projectSteps, runText as text } from "./run-steps";
import { runFlow } from "./run-flow";
import { inactivityRanges } from "./run-time";
import { viewTimeline } from "@corvo/qa-replay";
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
import { runEventSchema } from "@corvo/qa-engine/protocol";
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
      const flow = await runFlow(this.root, run.flow, executionSnapshot).catch(() => null);
      let recordings: RunDetail["recordings"] = [];
      let recording: RunDetail["recording"];
      try {
        const manifest = await new ReplayReader(this.root, `runs/${id}/stage/`).manifest();
        recordings = (manifest?.views ?? [])
          .filter((v) => validViewId(v.view))
          .map((v) => {
            const timeline = viewTimeline(p.events, v.view);
            return {
              state: "available" as const,
              view: v.view,
              label: text(v.view),
              actor: timeline.actor,
              interval: { openedAt: timeline.openedAt, closedAt: timeline.closedAt },
              type: timeline.type ?? "Not recorded",
              warning: v.segments.some((s) => s.missing.length)
                ? "Parts of this recording are unavailable."
                : null,
            };
          });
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
                      ? text(f.title) + " — " + text(f.description)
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
          runDuration:
            result && result.finishedAt >= run.startedAt ? result.finishedAt - run.startedAt : null,
          duration: p.duration,
          initialTime: p.initialTime,
          inactivity: inactivityRanges(p.events),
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
    const { projection } = await new FileRunReader(this.root).readRun(id);
    const heal = projection.heals.find((h) => h.seq === Number(seq));
    const path = side === "before" ? heal?.beforeShot : heal?.shot;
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
    const { eventIndex, result } = await reader.readMetadata(id);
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
        finished: Boolean(result) && after >= eventIndex.lastSeq,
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
      const bytes = await new ArtifactReader(this.root)
        .read(`runs/${id}/stage/events.ndjson`, 4 * 1024 * 1024)
        .catch((error) => {
          if (hasCode(error, "ENOENT")) return Buffer.alloc(0);
          throw error;
        });
      const events = bytes
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => runEventSchema.parse(JSON.parse(line)));
      const anchor = (rows: typeof events) =>
        rows.find((e) => e.kind === "record_started" && e.view === viewId);
      const a = anchor(run.projection.events),
        b = anchor(events);
      return {
        index,
        viewport: view.viewport,
        timeline: viewTimeline(run.projection.events, viewId),
        offset: a && b ? a.t - b.t : 0,
        warning: a && b ? null : "Clock anchor missing. Using stage time.",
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
