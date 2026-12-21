import { describe, expect, it } from "vitest";
import type { RunEvent, StageClock } from "@corvo/qa-engine/protocol";
import {
  carryTime,
  clockOffset,
  ownClockReason,
  playerClock,
  playerEnd,
  playerTimeline,
  recordingTime,
  runAlignment,
  type PlayerClock,
} from "./alignment";

const said = (...clocks: StageClock[]) =>
  clocks.map((clock, i) => ({
    seq: i + 1,
    t: i,
    by: "conductor",
    kind: "stage_clock",
    clock,
  })) as RunEvent[];
const measuring: StageClock = { unavailable: "measuring" };
const offset = 640;
const states = {
  measured: runAlignment(said(measuring, { offset, error: 2 })),
  measuring: runAlignment(said(measuring)),
  unavailable: runAlignment(said(measuring, { unavailable: "imprecise" })),
  legacy: runAlignment([{ seq: 1, t: 0, by: "agent", kind: "agent_text", text: "Hi" }]),
};
/** What the player counts in each state, with recordings. */
const clocks = {
  measured: playerClock(states.measured, true),
  measuring: playerClock(states.measuring, true),
  unavailable: playerClock(states.unavailable, true),
  legacy: playerClock(states.legacy, true),
};
const log = playerClock(states.measuring, false);

it("reads the state from the last thing the log says about the stage's clock", () => {
  expect(states).toEqual({
    measured: { state: "measured", offset, error: 2 },
    measuring: { state: "measuring" },
    unavailable: { state: "unavailable" },
    legacy: { state: "legacy" },
  });
  expect(runAlignment(said(measuring, { unavailable: "unanswered" }))).toEqual({
    state: "unavailable",
  });
  expect(runAlignment([])).toEqual({ state: "legacy" });
});

it("counts run time only when the recordings can be put on it", () => {
  expect(clocks.measured).toEqual({ basis: "run", offset });
  expect(clocks.legacy).toEqual({ basis: "run", offset: null });
  expect(clocks.measuring).toMatchObject({ basis: "recording" });
  expect(clocks.unavailable).toMatchObject({ basis: "recording" });
  expect(ownClockReason(clocks.measuring)).toMatch(
    /^Still aligning the recordings with this run\./
  );
  expect(ownClockReason(clocks.unavailable)).toMatch(/^The recordings could not be aligned/);
  expect(ownClockReason(clocks.measured)).toBeUndefined();
  expect(ownClockReason(clocks.legacy)).toBeUndefined();
  expect(Object.values(clocks).map(clockOffset)).toEqual([offset, 0, 0, null]);
  // Nothing to play: there is only the log, which is in run time.
  for (const state of Object.values(states)) expect(playerClock(state, false).basis).toBe("run");
});

describe("the player's end", () => {
  // The first event reached the stage 350 ms after the browser made it, so every frame that
  // counts from it is placed 350 ms after the time the stage received it.
  const late = 350;
  const block = (first: number, last: number, t: number) => ({
    seq: { first, last },
    timestamp: { first: 0, last: 5_000_000 + t },
    t: { first: 0, last: t },
  });
  const calibration = (seq: number, t: number, later: number) => ({
    document: `d${seq}`,
    seq,
    browserTime: 5_000_000 + t,
    t: t + later,
  });
  type Indexes = Parameters<typeof playerEnd>[2];
  const recording = {
    calibrations: [calibration(1, 0, late)],
    blocks: [block(1, 5, 4000), block(6, 9, 10_000)],
  };
  const read = (...indexes: object[]) => indexes as unknown as Indexes;
  const end = (state: keyof typeof clocks, run: number | null, ...indexes: object[]) =>
    playerEnd(clocks[state], run, read(...indexes));

  it.each(["measuring", "unavailable"] as const)(
    "is the last frame's own time while %s, whatever the run's length",
    (state) => {
      for (const run of [null, 100, 90_000]) expect(end(state, run, recording)).toBe(10_350);
      // The longest view decides.
      const other = { calibrations: [calibration(1, 0, 0)], blocks: [block(1, 9, 10_200)] };
      expect(end(state, null, other, recording)).toBe(10_350);
      expect(end(state, 90_000)).toBe(0);
    }
  );

  it("is the run's end once measured, or the last frame when that is later", () => {
    expect(end("measured", 90_000, recording)).toBe(90_000);
    expect(end("measured", 10_700, recording)).toBe(offset + 10_350);
    expect(end("measured", null, recording)).toBe(offset + 10_350);
    expect(end("measured", 90_000)).toBe(90_000);
    expect(end("measured", null)).toBeNull();
  });

  it("is the run's end for an old log, and while there is no recording", () => {
    expect(end("legacy", 100, recording)).toBe(100);
    expect(end("legacy", null, recording)).toBeNull();
    expect(playerEnd(log, 100, [])).toBe(100);
  });

  it("uses the calibration of the last frame's document, and the arrival without one", () => {
    const { blocks } = recording;
    const second = { calibrations: [calibration(1, 0, late), calibration(7, 6000, 20)], blocks };
    expect(end("unavailable", null, second)).toBe(10_020);
    expect(end("unavailable", null, { calibrations: [], blocks })).toBe(10_000);
    // Browsers may report fractions. The end is a whole millisecond that still has the frame.
    const [calibrated] = recording.calibrations;
    const finer = { calibrations: [{ ...calibrated, browserTime: 4_999_999.6 }], blocks };
    expect(end("unavailable", null, finer)).toBe(10_351);
  });

  it("is never before a frame the player places", () => {
    const index = { calibrations: recording.calibrations };
    const frame = { seq: 9, t: 10_000, timestamp: 5_010_000 };
    expect(recordingTime(index as never, frame)).toBe(end("unavailable", null, recording));
  });
});

describe("where the player goes when its clock changes", () => {
  it.each<[string, PlayerClock, PlayerClock, number | null]>([
    ["measuring to measured", clocks.measuring, clocks.measured, 3000 + offset],
    ["measuring to unavailable", clocks.measuring, clocks.unavailable, 3000],
    ["measured to its own clock", clocks.measured, clocks.measuring, 3000 - offset],
    ["the log to recordings that are measured", log, clocks.measured, 3000],
    // Nothing says which moment of the recording this is.
    ["the log to recordings on their own clock", log, clocks.measuring, null],
    ["the log to recordings that could not be aligned", log, clocks.unavailable, null],
    ["an old log to its recordings", playerClock(states.legacy, false), clocks.legacy, 3000],
    ["measured to measured", clocks.measured, clocks.measured, 3000],
  ])("%s", (_, from, to, t) => expect(carryTime(3000, from, to)).toBe(t));

  it("follows a stage that started before the run", () => {
    expect(carryTime(3000, clocks.measuring, { basis: "run", offset: -200 })).toBe(2800);
  });
});

describe("when a view is open for the player", () => {
  const cursors = [{ t: 900, x: 1, y: 1, click: true }];
  const view = { actor: "a", type: "page" as const, cursors };
  // The first document counts from an event that arrived 350 ms late, the second from one on time.
  // So the first one's end is the last frame of all, though it is not in the last block.
  const index = {
    calibrations: [
      { seq: 1, browserTime: 1000, t: 350 },
      { seq: 5, browserTime: 5000, t: 4000 },
    ],
    blocks: [
      {
        seq: { first: 1, last: 4 },
        timestamp: { first: 1000, last: 4900 },
        t: { first: 0, last: 3900 },
      },
      {
        seq: { first: 5, last: 8 },
        timestamp: { first: 5000, last: 5100 },
        t: { first: 4000, last: 4100 },
      },
    ],
  } as unknown as Parameters<typeof playerTimeline>[2];
  const [first, last] = [350, 4250];
  const open = (
    state: keyof typeof clocks,
    openedAt: number,
    closedAt: number | null,
    read = index
  ) => {
    const timeline = playerTimeline({ ...view, openedAt, closedAt }, clocks[state], read);
    return [timeline.openedAt, timeline.closedAt];
  };

  it("covers every frame of a measured view, and more when the log says so", () => {
    expect(open("measured", 1200, 4800)).toEqual([offset + first, offset + last]);
    expect(open("measured", 1200, null)).toEqual([offset + first, null]);
    expect(open("measured", 700, 9000)).toEqual([700, 9000]);
    expect(playerEnd(clocks.measured, 0, [index!])).toBe(offset + last);
    // A stage that started long before the run: still a time in the run.
    const early = { basis: "run", offset: -3000 } as const;
    expect(playerTimeline({ ...view, openedAt: 5, closedAt: 10 }, early, index)).toMatchObject({
      openedAt: 0,
      closedAt: last - 3000,
    });
  });

  it("keeps what the log says for an old run, and without a readable recording", () => {
    expect(open("legacy", 1200, 2000)).toEqual([1200, 2000]);
    expect(open("legacy", 1200, null)).toEqual([1200, null]);
    expect(open("measured", 1200, 2000, null)).toEqual([1200, 2000]);
    expect(open("measured", 1200, 2000, { calibrations: [], blocks: [] })).toEqual([1200, 2000]);
  });

  it("is always on the recording's own clock, where nothing in run time counts", () => {
    for (const state of ["measuring", "unavailable"] as const)
      for (const closedAt of [null, 800])
        expect(playerTimeline({ ...view, openedAt: 700, closedAt }, clocks[state], index)).toEqual({
          ...view,
          openedAt: 0,
          closedAt: null,
          cursors: [],
        });
    for (const state of ["measured", "legacy"] as const)
      expect(
        playerTimeline({ ...view, openedAt: 0, closedAt: null }, clocks[state], index).cursors
      ).toBe(cursors);
  });
});
