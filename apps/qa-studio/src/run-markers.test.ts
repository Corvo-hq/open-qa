import { expect, it } from "vitest";
import type { RunEvent, StageClock } from "@corvo/qa-engine/protocol";
import { playbackTimeline } from "@corvo/qa-replay";
import {
  chapters,
  errorMarkers,
  groupMarkers,
  snapTarget,
  stepsAt,
  stepTicks,
} from "./run-markers";
import { missingRanges, replayClockOffset } from "./run-adapter";
import { inactivityRanges } from "./run-time";

const base = { by: "system" as const, view: "web", step: "s1" };
const events = [
  { ...base, seq: 1, t: 1000, kind: "console", level: "log", text: "fine" },
  { ...base, seq: 2, t: 2000, kind: "console", level: "error", text: "Boom token=abc" },
  {
    ...base,
    seq: 3,
    t: 3000,
    kind: "network",
    url: "https://api.test/v1/items?key=1",
    method: "GET",
    status: 200,
    ms: 5,
  },
  {
    ...base,
    seq: 4,
    t: 3100,
    kind: "network",
    url: "https://api.test/v1/items?key=1",
    method: "POST",
    status: 503,
    ms: 5,
  },
  {
    ...base,
    seq: 5,
    t: 3200,
    kind: "network",
    url: "https://api.test/x",
    method: "GET",
    ms: 5,
    error: "net::ERR_FAILED",
  },
  { ...base, seq: 6, t: 4000, kind: "page_error", message: "TypeError: x is undefined" },
  { ...base, seq: 7, t: 4100, kind: "page_crash" },
  {
    ...base,
    by: "conductor",
    seq: 8,
    t: 5000,
    kind: "expect_result",
    actor: "a",
    condition: { type: "web.visible", text: "Order confirmed" },
    result: { passed: false, evidence: {}, reason: "Missing" },
  },
  {
    ...base,
    by: "conductor",
    seq: 9,
    t: 5100,
    kind: "expect_result",
    actor: "a",
    condition: { type: "web.visible", text: "Header" },
    result: { passed: true, evidence: {} },
  },
  {
    ...base,
    by: "conductor",
    seq: 10,
    t: 6000,
    kind: "judge_result",
    actor: "a",
    condition: "The receipt is correct",
    result: { verdict: "failed", reason: "No", evidence: {} },
  },
  {
    ...base,
    by: "conductor",
    seq: 11,
    t: 6100,
    kind: "judge_result",
    actor: "a",
    condition: "The total matches",
    result: { verdict: "passed", reason: "Yes", evidence: {} },
  },
  {
    ...base,
    by: "conductor",
    seq: 12,
    t: 6200,
    kind: "judge_result",
    actor: "a",
    condition: "The tone is friendly",
    result: { verdict: "inconclusive", reason: "The page did not load", evidence: {} },
  },
] as RunEvent[];

it("marks failed checks, failed and inconclusive reviews, console errors, HTTP errors and page errors", () => {
  expect(errorMarkers(events)).toEqual([
    {
      t: 2000,
      kind: "console",
      label: "Console error: Boom token=[redacted]",
      view: "web",
      step: "s1",
    },
    { t: 3100, kind: "network", label: "POST 503 api.test/v1/items", view: "web", step: "s1" },
    { t: 3200, kind: "network", label: "GET failed api.test/x", view: "web", step: "s1" },
    {
      t: 4000,
      kind: "page_error",
      label: "Page error: TypeError: x is undefined",
      view: "web",
      step: "s1",
    },
    { t: 4100, kind: "page_crash", label: "Page crashed", view: "web", step: "s1" },
    {
      t: 5000,
      kind: "expect",
      label: "Check failed: “Order confirmed” is visible. Missing",
      view: "web",
      step: "s1",
    },
    {
      t: 6000,
      kind: "judge",
      label: "Review failed: The receipt is correct. No",
      view: "web",
      step: "s1",
    },
    {
      t: 6200,
      kind: "inconclusive",
      label: "Review inconclusive: The tone is friendly. The page did not load",
      view: "web",
      step: "s1",
    },
  ]);
});

it("places markers and chapters on the compressed progress bar", () => {
  // Idle from 10 s to 50 s is shown as one second: the bar is 21 s long.
  const timeline = playbackTimeline(60000, [{ start: 10000, end: 50000 }]);
  const position = (t: number) => (100 * timeline.toDisplay(t)) / timeline.duration;
  expect(timeline.duration).toBe(21000);
  const groups = groupMarkers(
    [
      { t: 5000, label: "a" },
      { t: 5100, label: "b" },
      { t: 30000, label: "c" },
      { t: 55000, label: "d" },
    ],
    position
  );
  expect(groups.map((g) => [Math.round(g.left * 100) / 100, g.items.map((i) => i.label)])).toEqual([
    [23.81, ["a", "b"]],
    [50, ["c"]],
    [76.19, ["d"]],
  ]);
  const steps = chapters(
    [
      { id: "one", name: "Open", seek: 0, end: 9000, status: "passed" },
      { id: "two", name: "Pay", seek: 50000, end: null, status: "failed" },
    ],
    60000,
    position
  );
  expect(steps).toEqual([
    {
      id: "one",
      index: 0,
      name: "Open",
      status: "passed",
      start: 0,
      end: 9000,
      ended: true,
      left: 0,
      width: 900 / 21,
    },
    {
      id: "two",
      index: 1,
      name: "Pay",
      status: "failed",
      start: 50000,
      end: 60000,
      ended: false,
      left: (100 * 11000) / 21000,
      width: (100 * 10000) / 21000,
    },
  ]);
});

it("treats long agent thinking as idle time for compression", () => {
  const ranges = inactivityRanges([
    { kind: "action", t: 1000, ms: 100 },
    { kind: "agent_text", t: 2000 },
    { kind: "usage", t: 9000 },
    { kind: "action", t: 30000, ms: 200 },
  ]);
  expect(ranges).toEqual([{ start: 2400, end: 29400 }]);
  const timeline = playbackTimeline(31000, ranges);
  expect(timeline.duration).toBe(31000 - 27000 + 1000);
  expect(timeline.toRun(timeline.toDisplay(29800))).toBeCloseTo(29800);
});

it("aligns recordings with stage-reported events, not the conductor's record_started copy", () => {
  const action = (t: number, tool: string, ms: number, view = "web") =>
    ({
      seq: 1,
      t,
      kind: "action",
      by: "agent",
      actor: "a",
      view,
      tool,
      args: {},
      ok: true,
      ms,
    }) as RunEvent;
  const started = (t: number, view = "web") =>
    ({
      seq: 1,
      t,
      kind: "record_started",
      by: "conductor",
      view,
      format: "rrweb",
      index: "i",
    }) as RunEvent;
  // The conductor logged record_started 644 ms late; actions keep stage time.
  expect(
    replayClockOffset(
      [started(4364), action(10985, "web_goto", 990), action(18231, "web_fill", 208)],
      [started(3720), action(10985, "web_goto", 990), action(18231, "web_fill", 208)],
      "web"
    )
  ).toBe(0);
  // Monotonic clamping can only delay run log copies; the smallest delay wins.
  expect(
    replayClockOffset(
      [action(1010, "web_click", 5), action(2000, "web_fill", 7)],
      [action(1000, "web_click", 5), action(2000, "web_fill", 7)],
      "web"
    )
  ).toBe(0);
  // Without stage-reported events the anchors remain the fallback.
  expect(replayClockOffset([started(500)], [started(100)], "web")).toBe(400);
  expect(replayClockOffset([], [], "web")).toBeNull();
  // Pairs from another view never decide this view's offset: "admin" acted, "web" did not.
  const run = [
    started(500, "web"),
    started(900, "admin"),
    action(3000, "web_click", 5, "admin"),
    action(4000, "web_fill", 7, "admin"),
  ];
  const stage = [
    started(100, "web"),
    started(300, "admin"),
    action(2700, "web_click", 5, "admin"),
    action(3700, "web_fill", 7, "admin"),
  ];
  expect(replayClockOffset(run, stage, "admin")).toBe(300);
  expect(replayClockOffset(run, stage, "web")).toBe(400);
  // Once "web" has its own pair, that pair decides.
  expect(
    replayClockOffset(
      [...run, action(5000, "web_click", 5, "web")],
      [...stage, action(4950, "web_click", 5, "web")],
      "web"
    )
  ).toBe(50);
});

it("uses the offset the run measured for every view, whatever its events suggest", () => {
  const event = (kind: string, t: number, view: string) =>
    ({ seq: 1, t, kind, by: "agent", actor: view, view, tool: "web_click", ms: 5 }) as RunEvent;
  const said = (clock: StageClock) =>
    ({ seq: 1, t: 900, kind: "stage_clock", by: "conductor", clock }) as RunEvent;
  const measuring = said({ unavailable: "measuring" });
  // Both were delivered late, by different amounts; pairing would give 760 and 1290.
  const logged = [event("action", 4760, "web"), event("action", 5290, "admin")];
  const stage = [event("action", 4000, "web"), event("action", 4000, "admin")];
  for (const view of ["web", "admin", "never-acted"])
    expect(
      replayClockOffset([measuring, said({ offset: 640, error: 2 }), ...logged], stage, view)
    ).toBe(640);
  expect(replayClockOffset([said({ offset: 0, error: 2 }), ...logged], stage, "web")).toBe(0);
  // A run that could not measure has no offset, however plausible its events look.
  const failed = said({ unavailable: "imprecise" });
  expect(replayClockOffset([measuring, failed, ...logged], stage, "web")).toBeNull();
  // Neither has one that is still measuring.
  expect(replayClockOffset([measuring, ...logged], stage, "web")).toBeNull();
  // An old log, which says nothing, keeps what its events suggest.
  expect(replayClockOffset(logged, stage, "web")).toBe(760);
  expect(replayClockOffset(logged, stage, "admin")).toBe(1290);
});

it("turns manifest gaps into run time ranges with reasons", () => {
  const block = (first: number, last: number, from: number, to: number) => ({
    seq: { first, last },
    t: { first: from, last: to },
    timestamp: { first: 70_000 + from, last: 70_000 + to },
  });
  const blocks = [block(1, 11, 1000, 2000), block(12, 20, 6000, 9000)];
  const index = { blocks, calibrations: [] } as unknown as Parameters<typeof missingRanges>[1];
  const view = {
    view: "web",
    index: "i",
    browser: "chromium",
    viewport: { width: 1, height: 1 },
    segments: [
      { document: "a", firstSeq: 1, lastSeq: 11, missing: ["unflushed-tail" as const] },
      { document: "b", firstSeq: 12, lastSeq: 20, missing: ["cross-origin-iframe" as const] },
    ],
  };
  expect(missingRanges(view, index, 100, { openedAt: 0, closedAt: 9500, duration: 10000 })).toEqual(
    [
      {
        start: 2100,
        end: 6100,
        reason: "unflushed-tail",
        label: "The last moments before the page closed or navigated were not saved",
      },
      {
        start: 6100,
        end: 9100,
        reason: "cross-origin-iframe",
        label: "Cross-origin iframe content was not recorded",
      },
    ]
  );
  // Where the player shows those frames: 350 ms after they arrived, like the calibration says.
  const late = {
    ...index,
    calibrations: [{ document: "a", seq: 1, browserTime: 71_000, t: 1350 }],
  };
  const bounds = { openedAt: 0, closedAt: 9500, duration: 10000 };
  expect(missingRanges(view, late, 100, bounds).map((r) => [r.start, r.end])).toEqual([
    [2450, 6450],
    [6450, 9450],
  ]);
});

it("marks where each finished step ends and leaves gaps between steps unnamed", () => {
  // Idle from 10 s to 50 s is shown as one second; "Open" ends at 9 s, "Pay" is still running.
  const timeline = playbackTimeline(60000, [{ start: 10000, end: 50000 }]);
  const position = (t: number) => (100 * timeline.toDisplay(t)) / timeline.duration;
  const list = chapters(
    [
      { id: "one", name: "Open", seek: 0, end: 9000, status: "passed" },
      { id: "two", name: "Pay", seek: 50000, end: null, status: "failed" },
    ],
    60000,
    position
  );
  const ticks = stepTicks(list);
  expect(ticks.map((t) => [t.edge, t.id, t.t, Math.round(t.left * 100) / 100])).toEqual([
    ["start", "one", 0, 0],
    ["end", "one", 9000, 42.86],
    ["start", "two", 50000, 52.38],
  ]);
  expect(stepsAt(list, 5000).map((s) => s.id)).toEqual(["one"]);
  expect(stepsAt(list, 9500)).toEqual([]);
  expect(stepsAt(list, 55000).map((s) => s.id)).toEqual(["two"]);
  // A click near the end tick lands on the end, not on the next step.
  expect(snapTarget(ticks, [], timeline.toDisplay, 9050, 200)).toEqual({ t: 9000 });
  expect(snapTarget(ticks, [], timeline.toDisplay, 11050, 200)).toEqual({ t: 50000, step: "two" });
  expect(snapTarget(ticks, [{ t: 9100 }], timeline.toDisplay, 9100, 200)).toEqual({ t: 9100 });
  expect(snapTarget(ticks, [], timeline.toDisplay, 5000, 200)).toBeUndefined();
  // With compression off the same ticks sit at their real times.
  const real = playbackTimeline(60000, [{ start: 10000, end: 50000 }], null);
  const flat = stepTicks(
    chapters(
      [{ id: "one", name: "Open", seek: 0, end: 9000, status: "passed" }],
      60000,
      (t) => (100 * real.toDisplay(t)) / real.duration
    )
  );
  expect(flat.map((t) => t.left)).toEqual([0, 15]);
});
