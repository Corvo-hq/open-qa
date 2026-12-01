import { expect, it } from "vitest";
import { replayCursorPoints, type ReplayView } from "./index";
import { actorRows, cursorAt, ReplayGroup, viewTimeline } from "./multi-view";
it("keeps actors together and observers last", () => {
  expect(actorRows([{ actor: null }, { actor: "a" }, { actor: "b" }, { actor: "a" }])).toEqual([
    [{ actor: "a" }, { actor: "a" }],
    [{ actor: "b" }],
    [{ actor: null }],
  ]);
});
it("interpolates cursor positions deterministically on backward seek and restores click pulses", () => {
  const points = [
    { t: 100, x: 20, y: 40, click: true },
    { t: 1100, x: 220, y: 240, click: true },
  ];
  expect(cursorAt([], 0)).toEqual({ x: 12, y: 12, click: false });
  expect(cursorAt(points, 50)).toEqual({ x: 20, y: 40, click: false });
  expect(cursorAt(points, 600)).toEqual({ x: 20, y: 40, click: false });
  expect(cursorAt(points, 1040)).toEqual({ x: 120, y: 140, click: false });
  expect(cursorAt(points, 1200)).toEqual({ x: 220, y: 240, click: true });
  expect(cursorAt(points, 100)).toEqual({ x: 20, y: 40, click: true });
});
it("holds the prior native position across blocks and keeps targeted type and scroll coordinates", () => {
  const view: ReplayView = {
    offset: 0,
    viewport: { width: 300, height: 300 },
    index: { schemaVersion: 1, view: "v", blocks: [], checkpoints: [], calibrations: [] },
    timeline: {
      actor: "a",
      type: "page",
      openedAt: 0,
      closedAt: null,
      cursors: [
        { t: 600, x: 100, y: 100, click: false },
        { t: 800, x: 200, y: 120, click: false },
      ],
    },
    blocks: {
      block: [
        {
          t: 500,
          seq: 1,
          view: "v",
          event: { timestamp: 500, type: 3, data: { source: 2, x: 0, y: 0, type: 5 } },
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
            data: { source: 6, positions: [{ x: 75, y: 60, timeOffset: -20 }] },
          },
        },
      ],
    },
  };
  const points = replayCursorPoints(view, { t: 100, x: 30, y: 40, click: false });
  expect(cursorAt(points, 420)).toEqual({ x: 30, y: 40, click: false });
  expect(cursorAt(points, 600)).toEqual({ x: 100, y: 100, click: false });
  expect(cursorAt(points, 800)).toEqual({ x: 200, y: 120, click: false });
  expect(cursorAt(points, 980)).toEqual({ x: 75, y: 60, click: false });
});
it("projects only viewport coordinates and converts pixel image coordinates", () => {
  expect(
    viewTimeline(
      [
        {
          seq: 1,
          t: 500,
          kind: "action",
          by: "agent",
          actor: "a",
          view: "v",
          tool: "click",
          args: { secret: "private" },
          ok: true,
          ms: 0,
          target: {
            layer: "pixel",
            x: 100,
            y: 50,
            image: { width: 400, height: 200 },
            viewport: { width: 800, height: 400 },
          },
        },
      ],
      "v"
    )
  ).toEqual({
    actor: "a",
    type: null,
    openedAt: 0,
    closedAt: null,
    cursors: [{ t: 500, x: 200, y: 100, click: true }],
  });
});
it("keeps the clock and other adapters running when one view fails", () => {
  const seen: number[] = [],
    errors: number[] = [];
  const healthy = {
    seek: (t: number) => {
      seen.push(t);
    },
    advance: (t: number) => {
      seen.push(t);
    },
    setSpeed() {},
    destroy() {},
  };
  const broken = {
    ...healthy,
    seek() {
      throw Error("broken");
    },
  };
  const group = new ReplayGroup([broken, healthy], (i) => errors.push(i));
  group.seek(100);
  group.advance(200);
  group.seek(50);
  expect(seen).toEqual([100, 200, 50]);
  expect(errors).toEqual([0, 0]);
});
it("retries a failed adapter on seek with the current speed, then resumes advancing it", () => {
  const seen: string[] = [];
  const recovering = {
    seek(t: number, playing = false) {
      seen.push(`seek:${t}:${playing}`);
      if (t === 100) throw Error("Missing recording segment");
    },
    advance(t: number) {
      seen.push(`advance:${t}`);
    },
    setSpeed(speed: number) {
      seen.push(`speed:${speed}`);
    },
    destroy() {
      seen.push("destroy");
    },
  };
  const group = new ReplayGroup([recovering], () => {});
  group.seek(100);
  group.advance(200);
  group.setSpeed(2);
  group.seek(50, true);
  group.advance(75);
  expect(seen).toEqual([
    "speed:1",
    "seek:100:false",
    "destroy",
    "speed:2",
    "seek:50:true",
    "advance:75",
  ]);
});
