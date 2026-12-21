import { describe, expect, it } from "vitest";
import type { ReplayAction } from "./actions";
import {
  cursorEffects,
  cursorPosition,
  cursorTrack,
  easeInOut,
  EFFECT_MS,
  MAX_MOVE_MS,
  moveDuration,
  type TrackPoint,
} from "./cursor";
import { focusAt, nativePointer, type ReplayView } from "./index";

const action = (fields: Partial<ReplayAction>): ReplayAction => ({
  seq: 1,
  view: "web",
  step: null,
  actor: null,
  start: 0,
  end: 0,
  tool: "web_click",
  kind: "click",
  label: "Click",
  point: null,
  to: null,
  role: null,
  name: null,
  ok: true,
  before: false,
  after: false,
  changed: null,
  ...fields,
});
const point = (t: number, x: number, y: number, source: TrackPoint["source"] = "action") => ({
  t,
  x,
  y,
  source,
});

describe("cursor interpolation", () => {
  it("eases in and out and scales movement time with distance, up to 600 ms", () => {
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(0.5)).toBe(0.5);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.25)).toBeLessThan(0.25);
    expect(easeInOut(0.75)).toBeGreaterThan(0.75);
    expect(moveDuration(0)).toBe(150);
    expect(moveDuration(200)).toBe(250);
    expect(moveDuration(5000)).toBe(MAX_MOVE_MS);
  });
  it("holds during thinking time, then glides and arrives exactly at the action", () => {
    // 1000 px apart: the move takes 600 ms and ends at t = 5000.
    const points = [point(1000, 0, 0), point(5000, 1000, 0)];
    expect(cursorPosition(points, 0)).toEqual({ x: 0, y: 0 });
    expect(cursorPosition(points, 4400)).toEqual({ x: 0, y: 0 });
    expect(cursorPosition(points, 4700)).toEqual({ x: 500, y: 0 });
    const early = cursorPosition(points, 4500)!.x;
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(1000 / 6); // ease-in starts slowly
    expect(cursorPosition(points, 5000)).toEqual({ x: 1000, y: 0 });
    expect(cursorPosition(points, 9000)).toEqual({ x: 1000, y: 0 });
    // Deterministic on backward seeks.
    expect(cursorPosition(points, 4700)).toEqual(cursorPosition(points, 4700));
    expect(cursorPosition([], 10)).toBeNull();
  });
  it("never teleports when actions are closer than the movement time", () => {
    const points = [point(1000, 0, 0), point(1200, 1000, 0)];
    expect(cursorPosition(points, 1100)).toEqual({ x: 500, y: 0 });
  });
  it("follows dense native samples linearly as the real trajectory", () => {
    const points = [
      point(0, 0, 0, "native"),
      point(20, 10, 0, "native"),
      point(40, 30, 0, "native"),
    ];
    expect(cursorPosition(points, 10)).toEqual({ x: 5, y: 0 });
    expect(cursorPosition(points, 30)).toEqual({ x: 20, y: 0 });
  });
  it("prefers real rrweb pointer data and keeps action points where rrweb has none", () => {
    const click = action({ seq: 1, start: 900, end: 1000, point: { x: 100, y: 100 } });
    const fill = action({
      seq: 2,
      start: 2000,
      end: 2100,
      kind: "type",
      tool: "web_fill",
      point: { x: 300, y: 40 },
    });
    const native = [point(980, 101, 99, "native")];
    const track = cursorTrack(native, [click, fill], [{ t: 981, x: 101, y: 99, kind: "click" }]);
    expect(track.points).toEqual([point(980, 101, 99, "native"), point(2040, 300, 40, "action")]);
    expect(track.presses).toEqual([{ t: 981, x: 101, y: 99, kind: "click" }]);
  });
  it("reserves native target IDs for the matching action before considering clock skew", () => {
    const point = { x: 100, y: 100 };
    const clicks = [
      action({ seq: 1, start: 700, end: 800, point }),
      action({ seq: 2, start: 820, end: 930, point }),
    ];
    const native = [{ kind: "click" as const, t: 900, ...point, nodeId: 8 }];
    expect([...cursorTrack([], clicks, native).actionPresses]).toEqual([[2, native[0]]]);
    // A recorded press may land off-center during an action (e.g. scrolling).
    expect(cursorTrack([], clicks, [{ ...native[0], y: 260 }]).actionPresses.get(2)?.nodeId).toBe(
      8
    );
  });
  it("shows rings for 800 ms, a double ring kind, and a drag path", () => {
    const track = cursorTrack(
      [],
      [
        action({ seq: 1, start: 100, end: 200, point: { x: 10, y: 10 } }),
        action({
          seq: 2,
          start: 1000,
          end: 1100,
          kind: "dblclick",
          tool: "screen_double_click",
          point: { x: 20, y: 20 },
        }),
        action({
          seq: 3,
          start: 3000,
          end: 3500,
          kind: "drag",
          tool: "screen_drag",
          point: { x: 0, y: 0 },
          to: { x: 50, y: 60 },
        }),
      ]
    );
    expect(cursorEffects(track, 140).ripples[0]).toMatchObject({
      x: 10,
      y: 10,
      kind: "click",
      progress: 0,
    });
    expect(cursorEffects(track, 140).pressed).toBe(true);
    expect(cursorEffects(track, 140 + EFFECT_MS - 1).ripples).toHaveLength(1);
    expect(cursorEffects(track, 140 + EFFECT_MS).ripples).toHaveLength(0);
    expect(cursorEffects(track, 1100).ripples[0].kind).toBe("dblclick");
    const drag = cursorEffects(track, 3200).drags[0];
    expect(drag.points).toEqual([
      { x: 0, y: 0 },
      { x: 50, y: 60 },
    ]);
    expect(cursorEffects(track, 3900).drags[0].progress).toBeCloseTo(0.5);
    expect(cursorPosition(track.points, 3500)).toEqual({ x: 50, y: 60 });
  });
});

it("reads rrweb pointer positions, clicks and focus targets in run time", () => {
  const view: ReplayView = {
    offset: 0,
    viewport: { width: 300, height: 300 },
    index: { schemaVersion: 1, view: "v", blocks: [], checkpoints: [], calibrations: [] },
    blocks: {
      block: [
        {
          t: 500,
          seq: 1,
          view: "v",
          event: { timestamp: 500, type: 3, data: { source: 2, type: 5, id: 7 } },
        },
        {
          t: 700,
          seq: 2,
          view: "v",
          event: { timestamp: 700, type: 3, data: { source: 3, x: 0, y: 150 } },
        },
        {
          t: 1000,
          seq: 3,
          view: "v",
          event: {
            timestamp: 1000,
            type: 3,
            data: { source: 1, positions: [{ x: 75, y: 60, timeOffset: -20 }] },
          },
        },
        {
          t: 1010,
          seq: 4,
          view: "v",
          event: { timestamp: 1010, type: 3, data: { source: 2, type: 4, x: 75, y: 60, id: 9 } },
        },
      ],
    },
  };
  expect(nativePointer(view)).toEqual({
    points: [point(980, 75, 60, "native"), point(1010, 75, 60, "native")],
    presses: [{ t: 1010, x: 75, y: 60, kind: "dblclick", nodeId: 9 }],
    focus: [{ t: 500, id: 7 }],
  });
});

it("drops keyboard focus on blur and when the document is rebuilt", () => {
  type Row = ReplayView["blocks"][string][number];
  const row = (t: number, seq: number, type: number, data: Row["event"]["data"]): Row => ({
    t,
    seq,
    view: "v",
    event: { timestamp: t, type, data },
  });
  const view: ReplayView = {
    offset: 0,
    viewport: { width: 300, height: 300 },
    index: { schemaVersion: 1, view: "v", blocks: [], checkpoints: [], calibrations: [] },
    blocks: {
      block: [
        row(100, 1, 3, { source: 2, type: 5, id: 7 }),
        row(300, 2, 3, { source: 2, type: 6, id: 7 }),
        row(500, 3, 3, { source: 2, type: 5, id: 8 }),
        // Focus moved to 9 before 8's blur arrived: 9 keeps focus.
        row(600, 4, 3, { source: 2, type: 5, id: 9 }),
        row(600, 5, 3, { source: 2, type: 6, id: 8 }),
        row(900, 6, 2, { node: {}, initialOffset: { top: 0, left: 0 } }),
      ],
    },
  };
  const { focus } = nativePointer(view);
  expect(focus).toEqual([
    { t: 100, id: 7 },
    { t: 300, id: null },
    { t: 500, id: 8 },
    { t: 600, id: 9 },
    { t: 900, id: null },
  ]);
  expect([50, 200, 400, 550, 700, 1000].map((t) => focusAt(focus, t))).toEqual([
    null,
    7,
    null,
    8,
    9,
    null,
  ]);
});
