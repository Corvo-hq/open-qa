import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { TooltipProvider } from "@/ui/components/tooltip";
import { compile, parseFlow, runFlow, type StageClient } from "@corvo/qa-engine";
import type {
  JsonObject,
  ReplayEvent,
  ReplayIndex,
  RunEvent,
  StageClock,
} from "@corvo/qa-engine/protocol";
import {
  FakeClock,
  FakeExecutor,
  FakeHooks,
  FakeStage,
  MemoryRunStore,
  ScriptedRuntime,
} from "@corvo/qa-engine/testing";
import { carryTime, ownClockReason, runTime, type ReplayView } from "@corvo/qa-replay";
import { RunAdapter } from "./run-adapter";
import { RunDetailView } from "./run-detail";
import { narrationAt, stepAt } from "./run-time";
import type { RunDetail } from "./run-types";
import type { LinkQuery } from "./urls";

const roots: string[] = [];
afterEach(() =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
);
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A page's rrweb recording. Its browser context has a wall clock of its own, set to `browser`. */
class Recording {
  readonly rows: ReplayEvent[] = [];
  private readonly opened: number;
  constructor(
    readonly view: string,
    private readonly browser: number,
    private readonly stageTime: () => number,
    /** How much later than the others the first events reached the stage. */
    private readonly delay: number
  ) {
    this.opened = stageTime();
    this.add(4, { href: "https://app.example.test/", width: 800, height: 600 });
    const element = (
      id: number,
      tagName: string,
      attributes = {},
      childNodes: JsonObject[] = []
    ) => ({
      id,
      type: 2,
      tagName,
      attributes,
      childNodes,
    });
    this.add(2, {
      initialOffset: { top: 0, left: 0 },
      node: {
        id: 1,
        type: 0,
        childNodes: [
          element(2, "html", {}, [
            element(3, "body", {}, [
              element(4, "h1", {}, [{ id: 5, type: 3, textContent: "Waiting" }]),
              element(6, "input", { "aria-label": "Name" }),
              element(7, "input", { "aria-label": "Reference", type: "password" }),
            ]),
          ]),
        ],
      },
    });
  }
  add(type: number, data: JsonObject) {
    const happened = this.stageTime();
    const timestamp = this.browser + happened - this.opened;
    const seq = this.rows.length + 1;
    this.rows.push({
      seq,
      t: happened + (seq > 2 ? 0 : this.delay),
      view: this.view,
      event: { type, timestamp, data },
    });
  }
  title(value: string) {
    this.add(3, { source: 0, texts: [{ id: 5, value }], attributes: [], removes: [], adds: [] });
  }
  type(id: number, text: string) {
    this.add(3, { source: 2, type: 5, id });
    this.add(3, { source: 5, id, text, isChecked: false });
  }
  async write(stage: string) {
    const { rows, view } = this;
    const raw = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    const bytes = gzipSync(raw);
    const path = "000001.ndjson.gz";
    const checkpoint = { meta: { block: path, seq: 1 }, snapshot: { block: path, seq: 2 } };
    const [first, last] = [rows[0], rows.at(-1)!];
    const index: ReplayIndex = {
      schemaVersion: 1,
      view,
      calibrations: [{ document: "d", seq: 1, browserTime: this.browser, t: first.t }],
      checkpoints: [checkpoint],
      blocks: [
        {
          path,
          seq: { first: first.seq, last: last.seq },
          timestamp: { first: first.event.timestamp, last: last.event.timestamp },
          t: { first: first.t, last: last.t },
          bytes: bytes.length,
          rawBytes: Buffer.byteLength(raw),
          sha256: createHash("sha256").update(bytes).digest("hex"),
          checkpoint,
        },
      ],
    };
    await mkdir(join(stage, "views", view), { recursive: true });
    await writeFile(join(stage, "views", view, path), bytes);
    await writeFile(join(stage, "views", view, "index.json"), JSON.stringify(index));
    return {
      view,
      index: `views/${view}/index.json`,
      browser: "Chromium",
      viewport: { width: 800, height: 600 },
      segments: [{ document: "d", firstSeq: 1, lastSeq: rows.length, missing: [] }],
    };
  }
}

const actors = ["alice", "bob"] as const;
const typed = [
  { tool: "web_fill", id: 6, name: "Name", value: "Ada", recorded: "Ada" },
  { tool: "web_fill", id: 7, name: "Reference", value: "s3cret-pin", recorded: "**********" },
];

/**
 * The real conductor runs two actors at once, each with a recorded page in its own context, against
 * a fake stage that boots 640 ms late and is `trip` away. Each page changes its title the moment one
 * of its steps starts, so every chapter tick belongs exactly on that change.
 */
async function recordedRun(trip: readonly [number, number], delay = 0) {
  const epoch = 1_800_000_000_000;
  const clock = new FakeClock(epoch);
  const recordings = new Map<string, Recording>();
  let stage!: FakeStage;
  let stageTime!: () => number;
  class LateExecutor extends FakeExecutor {
    override async provision(...args: Parameters<FakeExecutor["provision"]>) {
      clock.advance(640);
      return super.provision(...args);
    }
  }
  const store = new MemoryRunStore();
  const plan = compile(
    parseFlow({
      key: "clock",
      name: "Clock",
      story: "Two actors at once",
      tier: "T1",
      record: ["rrweb"],
      actors: Object.fromEntries(actors.map((a) => [a, { views: [a] }])),
      views: Object.fromEntries(actors.map((a) => [a, { surface: "web", start: "/" }])),
      steps: actors.flatMap((actor) =>
        [1, 2].map((n) => ({
          id: `${actor}-${n}`,
          actor,
          ...(n > 1 && { after: `${actor}-1` }),
          do: "Type",
        }))
      ),
    })
  );
  const { verdict } = await runFlow(plan, {
    executor: new LateExecutor(),
    placement: "local-host",
    connectStage: () => {
      const started = clock.now();
      stageTime = () => clock.now() - started;
      stage = new FakeStage({ now: stageTime });
      const [openView, setStep] = [stage.openView.bind(stage), stage.setStep.bind(stage)];
      return Object.assign(stage, {
        openView: (async (request, signal) => {
          const browser = (recordings.size + 1) * 5_000_000;
          recordings.set(request.actor, new Recording(request.view, browser, stageTime, delay));
          return openView(request, signal);
        }) satisfies StageClient["openView"],
        // The conductor asks for this in the same moment it logs that the step started.
        setStep: (async (request, signal) => {
          if (request.step) recordings.get(request.actor)!.title(request.step);
          return setStep(request, signal);
        }) satisfies StageClient["setStep"],
        health: (async () => {
          clock.advance(trip[0]);
          const t = stageTime();
          clock.advance(trip[1]);
          return { status: "ready", t };
        }) satisfies StageClient["health"],
      });
    },
    leases: { acquire: () => Promise.reject(new Error("No leases")), release: async () => {} },
    runtime: {
      id: "scripted",
      start: (options) => {
        const actor = actors.find((name) => options.actor.endsWith(name))!;
        const turns = typed.map((entry, i) => [
          { kind: "text" as const, text: `${actor} types ${entry.name}` },
          { kind: "tool_call" as const, id: `${actor}-${i}`, tool: entry.tool, args: {} },
          { kind: "turn_end" as const, reason: "done" as const },
        ]);
        let turn = 0;
        return new ScriptedRuntime(turns, async () => {
          const { id, tool, name, value, recorded } = typed[turn++];
          const recording = recordings.get(actor)!;
          await settle();
          clock.advance(1000);
          recording.type(id, recorded);
          stage.append({
            kind: "action",
            by: "agent",
            actor,
            step: `${actor}-${turn}`,
            view: recording.view,
            tool,
            args: { value },
            target: { layer: "semantic", role: "textbox", name },
            ok: true,
            ms: 100,
          });
          await settle();
          clock.advance(4000);
          // The page is still being recorded.
          recording.add(3, { source: 3, id: 3, x: 0, y: turn });
          return { ok: true, data: {}, ms: 100 };
        }).start(options);
      },
    },
    hooks: new FakeHooks(),
    store,
    clock,
    ids: { next: () => "r1" },
    target: { url: "https://app.example.test/" },
    brief: { qaMd: "Synthetic" },
    artifacts: () => ({ type: "directory", path: "stage" }),
    eventGraceMs: 0,
    retries: 0,
  });
  expect(verdict).toBe("passed");

  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  const directory = join(root, "runs/r1");
  const artifacts = join(directory, "stage");
  await mkdir(join(artifacts, "assets"), { recursive: true });
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  await writeFile(join(artifacts, "assets/index.json"), "{}");
  const views = [];
  for (const recording of recordings.values()) views.push(await recording.write(artifacts));
  const manifest = {
    schemaVersion: 1,
    format: "rrweb",
    recorder: { name: "@rrweb/record", version: "2.1.7" },
    player: { name: "@rrweb/replay", version: "2.1.7" },
    assets: "assets/index.json",
    views,
    warnings: [],
  };
  await writeFile(join(artifacts, "manifest.json"), JSON.stringify(manifest));
  const lines = (events: readonly unknown[]) =>
    events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  const reported = [];
  for await (const event of stage.events(0)) reported.push(event);
  await writeFile(join(artifacts, "events.ndjson"), lines(reported));
  const { run, result, events } = store.getRun("r1")!;
  const log = lines(events);
  await writeFile(join(directory, "events.ndjson"), log);
  const eventIndex = {
    bytes: Buffer.byteLength(log),
    count: events.length,
    lastSeq: events.length,
    lastT: events.at(-1)!.t,
  };
  await writeFile(join(directory, "run.json"), JSON.stringify({ run, result, eventIndex }));
  return { root, artifacts };
}

/** Rewrites what the run's log says about the stage's clock; null takes the event out. */
async function relog(root: string, change: (clock: StageClock) => StageClock | null) {
  const directory = join(root, "runs/r1");
  const events = (await readFile(join(directory, "events.ndjson"), "utf8")).trim().split("\n");
  const kept = events
    .map((line) => JSON.parse(line) as RunEvent)
    .flatMap((event): RunEvent[] => {
      if (event.kind !== "stage_clock") return [event];
      const clock = change(event.clock);
      return clock ? [{ ...event, clock }] : [];
    });
  const log = kept.map((event) => JSON.stringify(event)).join("\n") + "\n";
  await writeFile(join(directory, "events.ndjson"), log);
  const metadata = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
  Object.assign(metadata.eventIndex, { bytes: Buffer.byteLength(log), count: kept.length });
  await writeFile(join(directory, "run.json"), JSON.stringify(metadata));
}

const context = { principal: "local-owner", projectId: "fixture" } as const;
type Loaded = ReplayView & { rows: ReplayEvent[]; warning: string | null };
/** Everything Studio shows for the run, with each view's title changes in run time. */
async function shown(root: string) {
  const adapter = new RunAdapter(root, "fixture");
  const detail = await adapter.detail(context, "r1");
  if (detail.kind !== "success") throw new Error("detail failed");
  const views = [];
  for (const { view, actor } of detail.data.recordings) {
    const load = (kind: string, query = {}) =>
      adapter.replay(
        context,
        "r1",
        kind,
        new URLSearchParams({ view: view!, ...query })
      ) as Promise<Loaded>;
    const index = await load("index");
    const { rows } = await load("block", { id: "0" });
    const titles = rows.flatMap((row) => {
      const data = row.event.data as { texts?: { value: string }[] };
      return data.texts ? [{ step: data.texts[0].value, t: runTime(index, row) }] : [];
    });
    const last = rows.at(-1)!;
    views.push({
      actor: actor!,
      titles,
      warning: index.warning,
      arrived: last.t,
      end: runTime(index, last),
    });
  }
  return { ...detail.data, views };
}
/** The run page as it opens. */
function page(run: RunDetail, query: LinkQuery = {}) {
  const html = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(RunDetailView, { data: run, projectId: "fixture", query, onQuery: () => {} })
    )
  );
  const button = (label: string) => {
    const match = html.match(new RegExp(`<button(?:(?!<button)[^>])*>${label}</button>`));
    if (!match) throw new Error(`No ${label} button`);
    return { disabled: /\sdisabled=""/.test(match[0]) };
  };
  return { html, button, time: html.match(/data-run-time="(\d+)"/)?.[1] };
}

it.each([
  { name: "a local stage", trip: [0, 0], gap: 0 },
  // Slower there than back: the measurement is 10 ms off, within the 21 ms it allows for.
  { name: "a remote stage", trip: [30, 10], gap: -10 },
] as const)("puts both pages' changes on their own actor's chapters with $name", async (given) => {
  const { root } = await recordedRun(given.trip);
  const run = await shown(root);
  expect(run.views.map((view) => view.actor).sort()).toEqual(["alice", "bob"]);
  for (const { actor, titles, warning } of run.views) {
    expect(warning).toBeNull();
    expect(titles.map((title) => title.step)).toEqual([`${actor}-1`, `${actor}-2`]);
    for (const { step, t } of titles) {
      const chapter = run.steps.find((s) => s.id === step)!;
      expect(t - chapter.seek).toBe(given.gap);
      // On the chapter, the step and the caption belong to the actor on screen.
      expect(stepAt(run.steps, chapter.seek, actor)).toBe(step);
      expect(narrationAt(run.narration!, chapter.seek, chapter, actor)?.text).toBe(
        `${actor} types ${typed[Number(step.at(-1)) - 1].name}`
      );
      const action = run.actions!.find((a) => a.actor === actor && a.step === step)!;
      expect(action.end - chapter.seek).toBeGreaterThanOrEqual(1000 + given.gap);
    }
    expect(run.actions!.filter((a) => a.actor === actor).map((a) => a.label)).toEqual([
      'Type "Ada"',
      'Type "••••"',
    ]);
  }
  expect(JSON.stringify(run)).not.toContain("s3cret-pin");
  // Both pages were still while the actors waited.
  expect(run.inactivity).not.toEqual([]);
});

it("plays a measured recording without the stage's event log", async () => {
  const { root, artifacts } = await recordedRun([0, 0]);
  await writeFile(join(artifacts, "events.ndjson"), "corrupt");
  const run = await shown(root);
  for (const { titles } of run.views)
    for (const { step, t } of titles) expect(t).toBe(run.steps.find((s) => s.id === step)!.seek);
  // Nothing proves what was typed without it.
  expect(new Set(run.actions!.map((a) => a.label))).toEqual(new Set(['Type "••••"']));
});

it("plays a recording it could not align on its own clock, and uses no run time on it", async () => {
  const { root } = await recordedRun([260, 10]);
  const run = await shown(root);
  const reason = ownClockReason(run.clock);
  expect(reason).toMatch(/^The recordings could not be aligned with this run\. /);
  for (const { titles, warning } of run.views) {
    expect(warning).toBe("Not aligned with the run. Playing on its own clock.");
    // Stage time as recorded, not an offset pieced together from both logs' events.
    for (const { step, t } of titles)
      expect(run.steps.find((s) => s.id === step)!.seek - t).toBe(640);
  }
  // Nothing says which moment a typed value belongs to, so every one is masked.
  expect(new Set(run.actions!.map((a) => a.label))).toEqual(new Set(['Type "••••"']));
  expect(run).toMatchObject({ inactivity: [], markers: [], narration: [], initialTime: 0 });
  // The player runs to the end of the recordings; no view opens or closes at a run time.
  expect(run.duration).toBe(Math.max(...run.views.map((view) => view.end)));
  expect(run.recordings.map((r) => r.interval)).toEqual([
    { openedAt: 0, closedAt: null },
    { openedAt: 0, closedAt: null },
  ]);

  // A failed step, and a link to a time in the run: neither may move the recording.
  const failed = {
    ...run,
    status: { ...run.status, status: "failed" as const },
    steps: run.steps.map((s, i) => (i ? s : { ...s, status: "failed" as const, failure: 700 })),
  };
  const linked = { t: 5640, step: "alice-2" };
  const own = page(failed, linked);
  expect(own.time).toBe("0");
  expect(own.html).toContain(reason);
  expect(own.html).not.toMatch(/data-step|aria-current="step"|data-narration/);
  for (const label of ["Jump to failure", "Previous step", "Next step"])
    expect(own.button(label)).toEqual({ disabled: true });
  // The steps are still listed.
  for (const step of run.steps) expect(own.html).toContain(step.name);

  // The same page for the same run, aligned, has all of it.
  const aligned = page(
    { ...failed, clock: { basis: "run", offset: 640 }, duration: 60_000 },
    linked
  );
  expect(aligned.time).toBe("5640");
  expect(aligned.html).toMatch(/data-step="alice-1"/);
  expect(aligned.html).toMatch(/aria-current="step"/);
  expect(aligned.button("Jump to failure")).toEqual({ disabled: false });
});

it("treats a run that is still measuring like one that could not, until it is measured", async () => {
  const { root } = await recordedRun([0, 0]);
  const aligned = await shown(root);
  const measured = new Map(
    aligned.views.map((view) => [view.actor, view.titles.map((title) => title.t)])
  );
  // The log as it is until the measurement ends.
  await relog(root, (clock) => ("offset" in clock ? null : clock));
  const run = await shown(root);
  expect(ownClockReason(run.clock)).toMatch(/^Still aligning the recordings with this run\. /);
  expect(new Set(run.actions!.map((a) => a.label))).toEqual(new Set(['Type "••••"']));
  expect(page(run).html).not.toMatch(/data-step/);
  // The player adds this much to its position, and is on the same change of the page.
  for (const { actor, titles } of run.views)
    expect(titles.map(({ t }) => carryTime(t, run.clock, aligned.clock))).toEqual(
      measured.get(actor)
    );
});

it.each([
  ["measured", [0, 0], (clock: StageClock) => clock, 640],
  ["unavailable", [260, 10], (clock: StageClock) => clock, 0],
  ["measuring", [0, 0], (clock: StageClock) => ("offset" in clock ? null : clock), 0],
] as const)(
  "plays to the last frame while %s, even when it is placed after it arrived",
  async (state, trip, change, offset) => {
    // Every frame counts from the first, which reached the stage 350 ms late.
    const { root } = await recordedRun(trip, 350);
    await relog(root, change);
    const run = await shown(root);
    expect(run.clock.basis).toBe(state === "measured" ? "run" : "recording");
    const end = Math.max(...run.views.map((view) => view.end));
    expect(end).toBe(Math.max(...run.views.map((view) => view.arrived)) + 350 + offset);
    expect(run.duration).toBe(end);
  }
);

it("keeps the run's own end for an old log", async () => {
  const { root } = await recordedRun([0, 0], 350);
  const { duration } = await shown(root);
  await relog(root, () => null);
  const run = await shown(root);
  expect(run.clock).toEqual({ basis: "run", offset: null });
  expect(run.duration).toBeLessThan(duration!);
});
