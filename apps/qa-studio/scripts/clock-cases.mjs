import { commitEvent, multiViewFixture } from "./multi-view-fixture.mjs";

/*
 * The same run in every state its clocks can be in, with its views still open or closed at the end,
 * and what a player must make of it. Studio and the offline report are checked against this one
 * table. Everything that differs between the clocks would show:
 *
 * - The stage started 640 ms after the run.
 * - The recording's last frames, up to the one that says 29950, are placed 350 ms after they
 *   arrived.
 * - The run logs that a view opened 200 ms after its first frame, and that it closed 60 ms after
 *   its last frame arrived.
 */
export const OFFSET = 640;
const END = 30_660;
const clocks = {
  log: { unavailable: "measuring" },
  measuring: { unavailable: "measuring" },
  measured: { offset: OFFSET, error: 2 },
  unavailable: { unavailable: "imprecise" },
  legacy: undefined,
};

// Each view's first and last frame, on the recording's own clock.
const frames = {
  "alice.web": [50, 30_300],
  "alice.email": [430, 30_130],
  "bob.web": [690, 29_990],
  observer: [1000, 23_800],
};
const views = Object.keys(frames);
const each = (value) => Object.fromEntries(views.map((view) => [view, value(view)]));
const own = {
  basis: "recording",
  offset: 0,
  duration: 30_300,
  open: each(() => [0, null]),
  closed: each(() => [0, null]),
  // What Alice's page says at the player's end.
  screen: { open: "29950", closed: "29950" },
};
const expected = {
  log: { basis: "run", duration: END, open: {}, closed: {}, screen: { open: null, closed: null } },
  measuring: own,
  unavailable: own,
  measured: {
    basis: "run",
    offset: OFFSET,
    duration: 30_940,
    // Open for all of its frames. Nobody logs when an observer opens.
    open: {
      "alice.web": [690, null],
      "alice.email": [1070, null],
      "bob.web": [1330, null],
      observer: [0, null],
    },
    closed: {
      "alice.web": [690, 30_940],
      "alice.email": [1070, 30_770],
      "bob.web": [1330, 30_630],
      observer: [0, 24_440],
    },
    screen: { open: "29950", closed: "29950" },
  },
  // Exactly what the old log says, although frames play before and after.
  legacy: {
    basis: "run",
    duration: END,
    open: {
      "alice.web": [250, null],
      "alice.email": [800, null],
      "bob.web": [1200, null],
      observer: [0, null],
    },
    closed: {
      "alice.web": [250, 30_010],
      "alice.email": [800, 30_010],
      "bob.web": [1200, 30_010],
      observer: [0, 24_010],
    },
    screen: { open: "29950", closed: "29650" },
  },
};

export const CLOCK_CASES = Object.keys(clocks).flatMap((state) =>
  ["open", "closed"].map((view) => {
    const { basis, offset = null, duration, screen, [view]: intervals } = expected[state];
    return {
      id: `${state}-${view}`,
      state,
      closed: view === "closed",
      basis,
      offset,
      duration,
      /** When each view opens and closes for the player. */
      intervals,
      frames,
      screen: screen[view],
    };
  })
);

/** Writes the run of a case. A `live` one has not finished. */
export function clockCaseFixture(root, { id, state, closed }, extras = {}) {
  return multiViewFixture(root, id, {
    clock: clocks[state],
    late: 350,
    missing: ["canvas"],
    unread: state === "log",
    end: END,
    bounds: ({ start, offset }, end) => {
      // An old log's views each have an offset of their own.
      const placed = (t) => (state === "legacy" ? t : t - offset + OFFSET);
      return { opened: placed(start) + 200, closed: closed ? placed(end - 50) + 60 : null };
    },
    ...extras,
  });
}

/** Logs what a live run found out about its stage's clock, in the middle of a phase. */
export const settleClock = (directory, state) =>
  commitEvent(directory, { kind: "stage_clock", by: "conductor", clock: clocks[state] });
