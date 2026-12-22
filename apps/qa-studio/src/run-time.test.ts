import { expect, it } from "vitest";
import {
  inactivityRanges,
  linkedSelection,
  narrationAt,
  quietRanges,
  parseTime,
  timeLabel,
  replaySelection,
  stepAt,
  viewForStep,
} from "./run-time";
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
  // Steps without an end are still running, so Bob's view keeps Bob's step.
  expect(stepAt(steps, 2000, "bob")).toBe("confirm");
  expect(stepAt(steps, 2000, null)).toBe("finish");
});

it("skips thinking time between actions even when background requests and telemetry continue", () => {
  expect(
    inactivityRanges([
      { kind: "action", t: 1000, ms: 500 },
      { kind: "network", t: 1600, status: 200, ms: 600 },
      { kind: "console", t: 1900, level: "info" },
      { kind: "usage", t: 2300 },
      { kind: "action", t: 3500, ms: 1000 },
      { kind: "action", t: 3400, ms: 200 },
      { kind: "expect_result", t: 4700 },
    ])
  ).toEqual([{ start: 1400, end: 2100 }]);
});

it("keeps step boundaries, errors and overlapping actions from every actor visible", () => {
  expect(
    inactivityRanges([
      { kind: "step_started", t: 100 },
      { kind: "action", t: 16000, ms: 8000 },
      { kind: "agent_text", t: 9500 },
      { kind: "network", t: 18600, status: 500, ms: 18000 },
      { kind: "console", t: 19500, level: "error" },
      { kind: "step_finished", t: 20500 },
    ])
  ).toEqual([
    { start: 500, end: 7600 },
    { start: 16400, end: 18200 },
  ]);
  expect(
    inactivityRanges([
      { kind: "record_started", t: 0 },
      { kind: "record_stopped", t: 60000 },
    ])
  ).toEqual([]);
});

it("follows the acting recording when parallel steps overlap", () => {
  // Alice's step runs 1000-9000; Bob starts later, 3000-7000, and both act in turns.
  const steps = [
    { id: "alice-review", actor: "alice", seek: 1000, end: 9000 },
    { id: "bob-confirm", actor: "bob", seek: 3000, end: 7000 },
    { id: "alice-done", actor: "alice", seek: 9500, end: null },
  ];
  // The latest-started step alone would pick Bob's step while Alice's view is on screen.
  expect(stepAt(steps, 4000, "alice")).toBe("alice-review");
  expect(stepAt(steps, 4000, "bob")).toBe("bob-confirm");
  // The action on screen names its step, even for a view without an actor.
  expect(stepAt(steps, 4000, null, "alice-review")).toBe("alice-review");
  expect(stepAt(steps, 4000, null, "bob-confirm")).toBe("bob-confirm");
  // A finished step's action no longer holds; Alice's own running step does.
  expect(stepAt(steps, 8000, "alice", "bob-confirm")).toBe("alice-review");
  // Between steps, each view keeps its actor's last step.
  expect(stepAt(steps, 9200, "alice")).toBe("alice-review");
  expect(stepAt(steps, 9200, "bob")).toBe("bob-confirm");
  expect(stepAt(steps, 9600, "alice")).toBe("alice-done");
  // A view never borrows another actor's step: Bob keeps his last one, Carol has none.
  expect(stepAt(steps, 9600, "bob")).toBe("bob-confirm");
  expect(stepAt(steps, 2000, "bob", "alice-review")).toBeUndefined();
  expect(stepAt(steps, 4000, "carol")).toBeUndefined();
});

it("shows narration only from the actor and step on screen", () => {
  const narration = [
    { t: 1200, actor: "alice", step: "alice-review", text: "Alice reads the order." },
    { t: 3200, actor: "bob", step: "bob-confirm", text: "Bob confirms delivery." },
    { t: 4500, actor: "alice", step: "alice-review", text: "Alice checks the total." },
    { t: 5000, actor: "bob", step: "bob-confirm", text: "Bob opens the parcel." },
  ];
  const alice = { id: "alice-review", actor: "alice", seek: 1000 };
  const bob = { id: "bob-confirm", actor: "bob", seek: 3000 };
  expect(narrationAt(narration, 4000, alice)?.text).toBe("Alice reads the order.");
  expect(narrationAt(narration, 5200, alice)?.text).toBe("Alice checks the total.");
  expect(narrationAt(narration, 4000, bob)?.text).toBe("Bob confirms delivery.");
  expect(narrationAt(narration, 5200, bob)?.text).toBe("Bob opens the parcel.");
  expect(narrationAt(narration, 1000, bob)).toBeUndefined();
  expect(narrationAt(narration, 5200)?.text).toBe("Bob opens the parcel.");
  // Without a step on screen, a view's actor still speaks only for itself.
  expect(narrationAt(narration, 5200, undefined, "alice")?.text).toBe("Alice checks the total.");
  expect(narrationAt(narration, 5200, undefined, "carol")).toBeUndefined();
  expect(narrationAt([{ t: 1, text: "Whose?" }], 2, undefined, "carol")).toBeUndefined();
  // Nor when the step on screen belongs to someone else.
  expect(narrationAt(narration, 5200, bob, "bob")?.text).toBe("Bob opens the parcel.");
  expect(narrationAt(narration, 5200, bob, "carol")).toBeUndefined();
  expect(narrationAt(narration, 5200, bob, "alice")).toBeUndefined();
  expect(narrationAt(narration, 5200, bob, null)?.text).toBe("Bob opens the parcel.");
  // Words logged outside any step still belong to their actor: Bob's never caption Alice's step.
  const unstepped = [...narration, { t: 4800, actor: "bob", text: "Bob waits for the courier." }];
  expect(narrationAt(unstepped, 4900, alice)?.text).toBe("Alice checks the total.");
  expect(narrationAt(unstepped, 4900, bob)?.text).toBe("Bob waits for the courier.");
  // And words from another step of the same actor do not either.
  const other = [...narration, { t: 4800, actor: "alice", step: "alice-pay", text: "Pay." }];
  expect(narrationAt(other, 4900, alice)?.text).toBe("Alice checks the total.");
});

it("keeps page changes out of the shortened thinking time", () => {
  const gaps = [
    { start: 1000, end: 20000 },
    { start: 30000, end: 32000 },
  ];
  // The page updated itself at 8 s and scrolled from 14 s to 14.5 s while the agent waited.
  expect(
    quietRanges(gaps, [
      { start: 8000, end: 8000 },
      { start: 14000, end: 14500 },
      { start: 31000, end: 31200 },
    ])
  ).toEqual([
    { start: 1000, end: 7700 },
    { start: 8300, end: 13700 },
    { start: 14800, end: 20000 },
  ]);
  expect(quietRanges(gaps, [])).toEqual(gaps);
  expect(quietRanges(gaps, [{ start: 0, end: 40000 }])).toEqual([]);
});

it("opens a step on its own actor's view", () => {
  const recordings = [
    { view: "alice.web", actor: "alice" },
    { view: "alice.email", actor: "alice" },
    { view: "bob.web", actor: "bob" },
    { view: "carol.web", actor: "carol" },
    { view: "observer", actor: null },
  ];
  const review = { id: "review", actor: "alice", status: "passed" };
  const confirm = { id: "confirm", actor: "bob", status: "failed", failureView: "bob.web" };
  const pack = { id: "pack", actor: "dave", status: "passed" };
  const steps = [review, confirm, pack];
  expect(viewForStep(recordings, confirm, "carol.web")).toBe("bob.web");
  expect(viewForStep(recordings, confirm, "observer")).toBe("bob.web");
  expect(viewForStep(recordings, review, "alice.email")).toBe("alice.email");
  // Dave has no recording: nobody else's screen stands in, but a view no actor owns can.
  expect(viewForStep(recordings, pack, "carol.web")).toBeNull();
  expect(viewForStep(recordings, pack, null)).toBeNull();
  expect(viewForStep(recordings, pack, "observer")).toBe("observer");

  const open = (link: Parameters<typeof linkedSelection>[2]) =>
    linkedSelection(recordings, steps, link);
  // A link whose step and view disagree opens the step's actor's view.
  expect(open({ t: 4500, step: "confirm", view: "carol.web" })).toEqual({
    step: "confirm",
    view: "bob.web",
  });
  expect(open({ step: "review", view: "alice.email" }).view).toBe("alice.email");
  expect(open({ step: "review" }).view).toBe("alice.web");
  // A view no actor owns shows any step, so the app's own links to it still open there.
  expect(open({ t: 4500, step: "confirm", view: "observer" }).view).toBe("observer");
  // Naming only a time or a view never brings along another actor's step.
  expect(open({ t: 4500, view: "carol.web" })).toEqual({ view: "carol.web", step: undefined });
  expect(open({ view: "carol.web" })).toEqual({ view: "carol.web", step: undefined });
  expect(open({ view: "bob.web" })).toEqual({ view: "bob.web", step: "confirm" });
  // Nothing named: the failure, on the view it was seen on, else on its actor's.
  expect(open({})).toEqual({ view: "bob.web", step: "confirm" });
  expect(open({ view: "gone" })).toEqual({ view: "bob.web", step: "confirm" });
  const elsewhere = [review, { ...confirm, failureView: "observer" }];
  expect(linkedSelection(recordings, elsewhere, {}).view).toBe("observer");
  expect(linkedSelection(recordings, elsewhere, { step: "confirm" }).view).toBe("observer");
  const unseen = [review, { ...confirm, failureView: null }];
  expect(linkedSelection(recordings, unseen, {})).toEqual({ view: "bob.web", step: "confirm" });
  // A step whose actor has no recording says whose is missing, linked or failed.
  const missing = { step: "pack", view: null, absent: "dave" };
  expect(open({ t: 4500, step: "pack", view: "carol.web" })).toEqual(missing);
  expect(open({ step: "pack" })).toEqual(missing);
  expect(open({ step: "pack", view: "observer" })).toEqual({ step: "pack", view: "observer" });
  const failedPack = { ...pack, status: "failed", failureView: "dave.web" };
  expect(linkedSelection(recordings, [review, failedPack], {})).toEqual(missing);
  expect(linkedSelection([], steps, {})).toEqual({ view: null, step: "confirm", absent: "bob" });
});

it("does not take word about the stage's clock for something happening in the run", () => {
  const thinking = [
    { t: 1000, kind: "action", ms: 0 },
    { t: 30_000, kind: "action", ms: 0 },
  ];
  const ranges = inactivityRanges(thinking);
  expect(ranges).toHaveLength(1);
  expect(inactivityRanges([...thinking, { t: 15_000, kind: "stage_clock" }])).toEqual(ranges);
});
