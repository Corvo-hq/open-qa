import { expect, it } from "vitest";
import { checkpointTimes, replayWindow, runTime, type ReplayView } from "./index";
const view: ReplayView = {
  offset: 500,
  viewport: { width: 800, height: 600 },
  index: {
    schemaVersion: 1,
    view: "web",
    calibrations: [
      { document: "a", seq: 1, browserTime: 10000, t: 100 },
      { document: "b", seq: 4, browserTime: 5000, t: 500 },
    ],
    checkpoints: [
      { meta: { block: "a", seq: 1 }, snapshot: { block: "a", seq: 2 } },
      { meta: { block: "b", seq: 4 }, snapshot: { block: "b", seq: 5 } },
    ],
    blocks: ["a", "b"].map((path) => ({
      path,
      seq: { first: 1, last: 5 },
      timestamp: { first: 0, last: 0 },
      t: { first: 0, last: 0 },
      bytes: 0,
      rawBytes: 0,
      sha256: "0".repeat(64),
      checkpoint: null,
    })),
  },
  blocks: {
    a: [1, 2, 3].map((seq) => ({
      seq,
      t: 200,
      view: "web",
      event: { type: seq === 1 ? 4 : seq === 2 ? 2 : 3, timestamp: 10000 + seq * 10, data: {} },
    })),
    b: [4, 5, 6].map((seq) => ({
      seq,
      t: 600,
      view: "web",
      event: { type: seq === 4 ? 4 : seq === 5 ? 2 : 3, timestamp: 5000 + seq * 10, data: {} },
    })),
  },
};
it("uses per-document calibrations even when the browser clock moves backwards", () => {
  expect(runTime(view, view.blocks.a[0])).toBe(610);
  expect(runTime(view, view.blocks.b[0])).toBe(1040);
});
it("seeks from the newest checkpoint and restores the older one on backwards seeks", () => {
  expect(replayWindow(view, 1060).map((event) => event.timestamp)).toEqual([1040, 1050, 1060]);
  expect(replayWindow(view, 625).map((event) => event.timestamp)).toEqual([610, 620, 630]);
  expect(replayWindow(view, 500)).toEqual([]);
  expect(replayWindow(view, 625, true)).toHaveLength(6);
});
it("leaves later full snapshots and their metadata for the next presentation", () => {
  expect(checkpointTimes(view)).toEqual([620, 1050]);
  expect(replayWindow(view, 625, true, true).map((event) => event.timestamp)).toEqual([
    610, 620, 630,
  ]);
  expect(replayWindow(view, 1050, true, true).map((event) => event.timestamp)).toEqual([
    1040, 1050, 1060,
  ]);
});
