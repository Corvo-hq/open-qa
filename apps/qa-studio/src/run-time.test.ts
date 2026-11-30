import { expect, it } from "vitest";
import { inactivityRanges, parseTime, timeLabel, replaySelection, stepAt } from "./run-time";
it("parses recorded time without rounding to seconds or accepting overflow", () => {
  expect(parseTime("00:31.125", 42000)).toBe(31125);
  for (const value of ["00:60", "-1", "Infinity", "00:43", "1:02.1234"])
    expect(parseTime(value, 42000)).toBeNull();
  expect(timeLabel(31125, true)).toBe("00:31.125");
});
it("loads checkpoint blocks through the seek plus one block when playing", () => {
  const index = {
    calibrations: [],
    checkpoints: [
      { meta: { block: "0.ndjson.gz", seq: 1 }, snapshot: { block: "0.ndjson.gz", seq: 2 } },
    ],
    blocks: [0, 1, 2].map((n) => ({
      path: `${n}.ndjson.gz`,
      t: { first: n * 10000, last: n * 10000 + 9999 },
      timestamp: { first: n * 10000, last: n * 10000 + 9999 },
      seq: { first: n * 10 + 1, last: n * 10 + 10 },
      rawBytes: 100,
    })),
  };
  expect(replaySelection(index, 15000, 0, false)).toEqual([0, 1]);
  expect(replaySelection(index, 15000, 0, true)).toEqual([0, 1, 2]);
  expect(() =>
    replaySelection(
      { ...index, blocks: index.blocks.map((b) => ({ ...b, rawBytes: 33 * 1024 * 1024 })) },
      1000,
      0,
      false
    )
  ).toThrow("Recording too large");
});

it("breaks simultaneous step ties using the selected recording's actor", () => {
  const steps = [
    { id: "review", actor: "alice", seek: 1000 },
    { id: "confirm", actor: "bob", seek: 1000 },
    { id: "finish", actor: "alice", seek: 2000 },
  ];
  expect(stepAt(steps, 999, "bob")).toBeUndefined();
  expect(stepAt(steps, 1000, "alice")).toBe("review");
  expect(stepAt(steps, 1500, "bob")).toBe("confirm");
  expect(stepAt(steps, 1500, null)).toBe("review");
  expect(stepAt(steps, 2000, "bob")).toBe("finish");
});

it("compresses gaps between logged activity across actors without skipping long operations", () => {
  expect(inactivityRanges([{ t: 100 }, { t: 16000, ms: 8000 }, { t: 9500 }, { t: 20500 }])).toEqual(
    [{ start: 1100, end: 7000 }]
  );
  expect(inactivityRanges([])).toEqual([]);
});
