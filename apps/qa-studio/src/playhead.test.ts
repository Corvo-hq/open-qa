import { describe, expect, it } from "vitest";
import { playbackTimeline, playerClock, type Alignment, type PlayerClock } from "@corvo/qa-replay";
import { Playhead, timeOn } from "./playhead";

const offset = 640;
const measured: Alignment = { state: "measured", offset, error: 2 };
const clocks = {
  log: playerClock({ state: "measuring" }, false),
  measuring: playerClock({ state: "measuring" }, true),
  measured: playerClock(measured, true),
  unavailable: playerClock({ state: "unavailable" }, true),
  legacy: playerClock({ state: "legacy" }, true),
};
const long = playbackTimeline(60_000);
/** A player at `t`, with a wall clock the test moves. */
function player(clock: PlayerClock, t: number, timeline = long) {
  let wall = 1000;
  const head = new Playhead(timeline, clock, t, () => wall);
  return { head, wait: (ms: number) => (wall += ms) };
}

describe.each([
  ["measuring to measured", clocks.measuring, clocks.measured, offset, true],
  ["measuring to unavailable", clocks.measuring, clocks.unavailable, 0, false],
  ["the log to measured recordings", clocks.log, clocks.measured, 0, false],
  [
    "an old log to its recordings",
    playerClock({ state: "legacy" }, false),
    clocks.legacy,
    0,
    false,
  ],
] as const)("%s", (_, from, to, moved, changed) => {
  it("stays paused on the same moment", () => {
    const { head, wait } = player(from, 3000);
    expect(head.place(playbackTimeline(70_000), to, 5)).toBe(changed);
    expect(head).toMatchObject({ playing: false });
    expect(head.position()).toEqual({ t: 3000 + moved, on: to });
    wait(5000);
    expect(head.time()).toBe(3000 + moved);
  });

  it("keeps playing as fast as before, from the moment it had reached", () => {
    const { head, wait } = player(from, 3000);
    head.setSpeed(2);
    head.play();
    wait(500);
    head.place(playbackTimeline(70_000), to, 5);
    expect(head.playing).toBe(true);
    expect(head.time()).toBe(4000 + moved);
    wait(250);
    expect(head.time()).toBe(4500 + moved);
  });

  it("shows a position from before the change on the new clock", () => {
    const { head } = player(from, 3000);
    expect(timeOn(to, head.position(), 5, 70_000)).toBe(3000 + moved);
    expect(timeOn(to, head.position(), 5, 2000)).toBe(2000);
  });
});

it.each([clocks.measuring, clocks.unavailable])(
  "starts over, still playing or paused, when its first recordings have their own clock",
  (own) => {
    for (const playing of [false, true]) {
      const { head, wait } = player(clocks.log, 3000);
      head.setSpeed(4);
      if (playing) head.play();
      expect(timeOn(own, head.position(), 0, 60_000)).toBe(0);
      expect(head.place(playbackTimeline(9000), own, 0)).toBe(true);
      expect(head.time()).toBe(0);
      expect(head.playing).toBe(playing);
      wait(100);
      expect(head.time()).toBe(playing ? 400 : 0);
    }
  }
);

it("finds the same moment where the new timeline has idle ranges", () => {
  // The measurement also tells which ranges are idle: 1 s to 21 s of run time plays in 1 s.
  const { head, wait } = player(clocks.measuring, 29_360);
  head.play();
  head.place(playbackTimeline(60_000, [{ start: 1000, end: 21_000 }]), clocks.measured, 0);
  expect(head.time()).toBe(30_000);
  expect(head.display()).toBe(11_000);
  wait(1000);
  expect(head.time()).toBe(31_000);
});

it("does not move when a poll brings the same clock and timeline again", () => {
  const { head, wait } = player(clocks.measured, 3000);
  head.play();
  for (let i = 0; i < 3; i++) {
    wait(100.25);
    expect(head.place(long, { ...clocks.measured }, 0)).toBe(false);
  }
  expect(head.time()).toBe(3300);
  // A longer run: the same moment, and it can now play further.
  const { head: ended, wait: later } = player(clocks.measured, 59_000);
  ended.play();
  later(2000);
  expect(ended).toMatchObject({ ended: true });
  expect(ended.time()).toBe(60_000);
  ended.place(playbackTimeline(80_000), clocks.measured, 0);
  expect(ended.time()).toBe(60_000);
  expect(ended.ended).toBe(false);
});

it("plays to the end, stops there and starts again from the start", () => {
  const { head, wait } = player(clocks.unavailable, 0, playbackTimeline(10_350));
  head.play();
  wait(10_349);
  expect(head).toMatchObject({ ended: false });
  wait(500);
  expect(head).toMatchObject({ ended: true });
  expect(head.time()).toBe(10_350);
  head.pause();
  head.play();
  expect(head.time()).toBe(0);
  head.seek(5000);
  wait(100);
  expect(head.position()).toEqual({ t: 5000, on: clocks.unavailable });
  expect(head.playing).toBe(false);
});
