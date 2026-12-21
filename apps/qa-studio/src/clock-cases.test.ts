import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { TooltipProvider } from "@/ui/components/tooltip";
import type { ReplayEvent } from "@corvo/qa-engine/protocol";
import { playbackTimeline, runTime, type ReplayView } from "@corvo/qa-replay";
import { CLOCK_CASES, clockCaseFixture, OFFSET, settleClock } from "../scripts/clock-cases.mjs";
import { commitEvent, showRecordings } from "../scripts/multi-view-fixture.mjs";
import { Playhead } from "./playhead";
import { RunAdapter } from "./run-adapter";
import { RunDetailView } from "./run-detail";
import type { RunDetail } from "./run-types";

const roots: string[] = [];
afterEach(() =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
);
const context = { principal: "local-owner", projectId: "fixture" } as const;
async function studio() {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const adapter = new RunAdapter(root, "fixture");
  return {
    root,
    read: async (id: string) => {
      const detail = await adapter.detail(context, id);
      if (detail.kind !== "success") throw new Error("detail failed");
      return detail.data;
    },
    replay: (id: string, kind: string, query: Record<string, string>) =>
      adapter.replay(context, id, kind, new URLSearchParams(query)) as Promise<
        ReplayView & { rows: ReplayEvent[] }
      >,
  };
}
/** The run page as it opens, with the run time and place of everything drawn on the bar. */
function page(data: RunDetail) {
  const html = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(RunDetailView, { data, projectId: "fixture", query: {}, onQuery: () => {} })
    )
  );
  const places = (attribute: string) =>
    Object.fromEntries(
      [...html.matchAll(new RegExp(`${attribute}="([^"]+)" style="left:([\\d.]+)%`, "g"))].map(
        ([, id, left]) => [id, Number(left)]
      )
    );
  const failure = html.match(/<button(?:(?!<button)[^>])*>Jump to failure<\/button>/)![0];
  return {
    starts: places("data-step"),
    ends: places("data-step-end"),
    jumps: !/\sdisabled=""/.test(failure),
  };
}

it.each(CLOCK_CASES)("shows every frame of every view where it belongs: $id", async (given) => {
  const { root, read, replay } = await studio();
  await clockCaseFixture(root, given);
  const run = await read(given.id);
  // What the player counts, and where it ends.
  expect(run.clock.basis).toBe(given.basis);
  expect(run.clock.basis === "run" ? run.clock.offset : 0).toBe(given.offset);
  expect(run.duration).toBe(given.duration);

  // When each view opens and closes, for the page and for the frame that draws the view.
  const intervals = Object.fromEntries(
    run.recordings.map((r) => [r.view, [r.interval!.openedAt, r.interval!.closedAt]])
  );
  expect(intervals).toEqual(given.intervals);
  for (const { view, interval, missing } of run.recordings) {
    const index = await replay(given.id, "index", { view: view! });
    expect(index.timeline).toMatchObject(interval!);
    const placed: number[] = [];
    for (const id of index.index.blocks.keys())
      for (const row of (await replay(given.id, "block", { view: view!, id: String(id) })).rows)
        placed.push(runTime(index, row));
    const [first, last] = [Math.min(...placed), Math.max(...placed)];
    // Only an old log's guess may differ by view, and only it may leave frames out.
    if (given.state !== "legacy") {
      expect([first, last]).toEqual(
        (given.frames as Record<string, number[]>)[view!]!.map((t) => t + given.offset!)
      );
      expect(first).toBeGreaterThanOrEqual(interval!.openedAt);
      expect(last).toBeLessThanOrEqual(interval!.closedAt ?? run.duration!);
      expect(last).toBeLessThanOrEqual(run.duration!);
    }
    // The canvas nobody recorded is missing for as long as there are frames.
    expect(missing).toMatchObject([{ start: first, end: last }]);
  }

  // Steps, checks, words and jumps are in run time: on the bar only when it counts that.
  const { starts, ends, jumps } = page(run);
  // With only a log to show, its quiet parts are drawn short.
  const bar = playbackTimeline(given.duration, run.inactivity);
  const at = (t: number) => (100 * bar.toDisplay(t)) / bar.duration;
  const runTimes = given.basis === "run";
  expect(Object.keys(starts)).toEqual(runTimes ? ["review-order", "confirm-delivery"] : []);
  expect(Object.keys(ends)).toEqual(runTimes ? ["confirm-delivery", "review-order"] : []);
  expect(jumps).toBe(runTimes);
  expect(run.markers!.length > 0).toBe(runTimes);
  expect(run.narration!.length > 0).toBe(runTimes);
  if (runTimes) {
    expect(starts["review-order"]).toBeCloseTo(at(1800), 3);
    expect(starts["confirm-delivery"]).toBeCloseTo(at(1900), 3);
    expect(ends["review-order"]).toBeCloseTo(at(20_000), 3);
  }
  // Every page changes all the time, so nothing plays faster once there is a page to see.
  if (given.state !== "log") expect(run.inactivity).toEqual([]);
});

it.each([
  ["measured", OFFSET],
  ["unavailable", 0],
] as const)(
  "stays on its moment when a live run gets its recordings, then turns out %s",
  async (state, moved) => {
    const { root, read } = await studio();
    const live = { id: "live", state: "log", closed: false };
    const { directory } = await clockCaseFixture(root, live, { live: true });
    let run = await read("live");
    let wall = 0;
    const timeline = () => playbackTimeline(run.duration!, run.inactivity);
    const head = (playing: boolean) => {
      const head = new Playhead(timeline(), run.clock, 5000, () => wall);
      if (playing) head.play();
      return head;
    };
    const heads = [head(false), head(true)];
    const times = () => heads.map((head) => head.shown().t);
    const update = async () => {
      run = await read("live");
      for (const head of heads) head.place(timeline(), run.clock, run.initialTime);
    };
    expect(run).toMatchObject({ clock: { basis: "run", offset: null }, recordings: [] });
    expect(times()).toEqual([5000, 5000]);

    await showRecordings(directory);
    await commitEvent(directory, { kind: "agent_text", by: "agent", text: "Done" });
    await update();
    expect(run).toMatchObject({ clock: { basis: "recording" }, duration: 30_300 });
    expect(times()).toEqual([0, 0]);

    wall += 700;
    await settleClock(directory, state);
    await update();
    expect(run.clock.basis).toBe(state === "measured" ? "run" : "recording");
    expect(times()).toEqual([moved, 700 + moved]);
    expect(heads.map((head) => head.shown().playing)).toEqual([false, true]);
  }
);
