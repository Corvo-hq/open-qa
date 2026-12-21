import { expect, it } from "vitest";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { playbackTimeline } from "@corvo/qa-replay";
import { chapters, errorMarkers, groupMarkers } from "./run-markers";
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
] as RunEvent[];

it("marks failed checks, failed reviews, console errors, HTTP errors and page errors", () => {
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
      label: "Review failed: The receipt is correct",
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
  const action = (t: number, tool: string, ms: number, by: "agent" | "conductor" = "agent") =>
    ({
      seq: 1,
      t,
      kind: "action",
      by,
      actor: "a",
      view: "web",
      tool,
      args: {},
      ok: true,
      ms,
    }) as RunEvent;
  const started = (t: number) =>
    ({
      seq: 1,
      t,
      kind: "record_started",
      by: "conductor",
      view: "web",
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
});

it("turns manifest gaps into run time ranges with reasons", () => {
  const index = {
    blocks: [
      { seq: { first: 1, last: 11 }, t: { first: 1000, last: 2000 } },
      { seq: { first: 12, last: 20 }, t: { first: 6000, last: 9000 } },
    ],
  } as Parameters<typeof missingRanges>[1];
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
});
