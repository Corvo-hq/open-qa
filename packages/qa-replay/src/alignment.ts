import type { ReplayEvent, ReplayIndex, RunEvent } from "@corvo/qa-engine/protocol";
import type { ViewTimeline } from "./multi-view";

/*
 * Which clock a run's recordings and its player use. This file decides it for every reader.
 *
 * | State       | What the log says              | The player counts    | A recording is placed at | It ends at                                |
 * | ----------- | ------------------------------ | -------------------- | ------------------------ | ----------------------------------------- |
 * | measured    | last `stage_clock`: an offset  | run time             | its own time + offset    | the run's end, or the last frame if later |
 * | measuring   | last `stage_clock`: measuring  | recording time       | its own time             | the last frame                            |
 * | unavailable | last `stage_clock`: no offset  | recording time       | its own time             | the last frame                            |
 * | legacy      | no `stage_clock`               | run time             | where its events suggest | the run's end                             |
 *
 * "Its own time" is always `recordingTime`, for the end as for every frame. While there is nothing
 * to play, the player shows the log, so it counts run time in every state.
 *
 * A live run goes from no recording to one, and from measuring to measured or unavailable.
 * `carryTime` says where the player goes then.
 */
export type Alignment =
  | { state: "measured"; offset: number; error: number }
  | { state: "measuring" }
  | { state: "unavailable" }
  | { state: "legacy" };

export function runAlignment(events: readonly RunEvent[]): Alignment {
  let alignment: Alignment = { state: "legacy" };
  for (const event of events) {
    if (event.kind !== "stage_clock") continue;
    if ("offset" in event.clock) alignment = { state: "measured", ...event.clock };
    else if (event.clock.unavailable === "measuring") alignment = { state: "measuring" };
    else alignment = { state: "unavailable" };
  }
  return alignment;
}

/**
 * What the player's times count. On the `run` clock, a view's recording is `offset` later than its
 * own time; null when each view has its own guess. On the `recording` clock no run time may
 * place, seek or label anything, and `reason` says so to the user.
 */
export type PlayerClock =
  | { basis: "run"; offset: number | null }
  | { basis: "recording"; reason: string };

const CONSEQUENCE =
  "They play on their own clock. Step and problem markers, captions and jumps to run times are off, and typed text is hidden.";

export function playerClock(alignment: Alignment, hasRecordings: boolean): PlayerClock {
  if (alignment.state === "measured") return { basis: "run", offset: alignment.offset };
  if (alignment.state === "legacy" || !hasRecordings) return { basis: "run", offset: null };
  const cause =
    alignment.state === "measuring"
      ? "Still aligning the recordings with this run."
      : "The recordings could not be aligned with this run.";
  return { basis: "recording", reason: `${cause} ${CONSEQUENCE}` };
}

/** Why no run time can be used on the recordings, when that is so. */
export const ownClockReason = (clock: PlayerClock) =>
  clock.basis === "recording" ? clock.reason : undefined;

/** Shown with each recording that plays on its own clock. */
export const OWN_CLOCK_NOTE = "Not aligned with the run. Playing on its own clock.";

/** What to add to every recording's own time; null when that differs by view. */
export const clockOffset = (clock: PlayerClock) => (clock.basis === "recording" ? 0 : clock.offset);

/**
 * Where the player goes when its clock changes, to stay on the same moment. Null when nothing says
 * which moment that is: a player that showed only the log starts over once a recording has its own
 * clock.
 */
export function carryTime(t: number, from: PlayerClock, to: PlayerClock): number | null {
  if (from.basis === to.basis) return t;
  const offset = from.basis === "run" ? from.offset : clockOffset(to);
  if (offset === null) return null;
  return from.basis === "run" ? t - offset : t + offset;
}

/**
 * An event's time on its recording's own clock. The browser's timestamp says when it happened;
 * `t` is only when the stage received it.
 */
export function recordingTime(
  index: Pick<ReplayIndex, "calibrations">,
  event: Pick<ReplayEvent, "seq" | "t"> & { timestamp: number }
) {
  const calibration = index.calibrations.findLast((entry) => entry.seq <= event.seq);
  return calibration ? event.timestamp - calibration.browserTime + calibration.t : event.t;
}

type Recorded = Pick<ReplayIndex, "calibrations" | "blocks">;
/** The player's end: never before the last frame it can place, or null when nothing says. */
export function playerEnd(
  clock: PlayerClock,
  runDuration: number | null,
  indexes: readonly Recorded[]
): number | null {
  const offset = clockOffset(clock);
  if (offset === null) return runDuration;
  const frames = indexes.flatMap((index) =>
    index.blocks.map(({ seq, timestamp, t }) =>
      Math.ceil(
        offset + recordingTime(index, { seq: seq.last, timestamp: timestamp.last, t: t.last })
      )
    )
  );
  if (clock.basis === "recording") return Math.max(0, ...frames);
  return frames.length || runDuration !== null ? Math.max(runDuration ?? 0, ...frames) : null;
}

/** A view's timeline for the player: on the recording's own clock, nothing that is in run time. */
export function playerTimeline(timeline: ViewTimeline, clock: PlayerClock): ViewTimeline {
  return clock.basis === "recording"
    ? { ...timeline, openedAt: 0, closedAt: null, cursors: [] }
    : timeline;
}
