import { readStageClock, type ReplayIndex, type RunEvent } from "@corvo/qa-engine/protocol";
import { viewTimeline, type ViewTimeline } from "./multi-view";

/**
 * How a run's recordings relate to its log. `measured`: run time is recording time plus `offset`,
 * give or take `error`. `legacy`: the log is from before runs measured this, and only its events
 * can suggest an offset. `unaligned`: nobody knows, so no run time may place, seek or label
 * anything in a recording; `reason` says so to the user.
 */
export type Alignment =
  | { state: "measured"; offset: number; error: number }
  | { state: "legacy" }
  | { state: "unaligned"; reason: string };

const CONSEQUENCE =
  "They play on their own clock. Step and problem markers, captions and jumps to run times are off, and typed text is hidden.";

/** The one place that decides whether run times may be used on recordings. */
export function runAlignment(events: readonly RunEvent[]): Alignment {
  const clock = readStageClock(events);
  if (!clock) return { state: "legacy" };
  if ("offset" in clock) return { state: "measured", offset: clock.offset, error: clock.error };
  const cause =
    clock.unavailable === "measuring"
      ? "Still aligning the recordings with this run."
      : "The recordings could not be aligned with this run.";
  return { state: "unaligned", reason: `${cause} ${CONSEQUENCE}` };
}

/** A view's timeline for its recording. Unaligned, it keeps nothing that is in run time. */
export function recordingTimeline(
  events: readonly RunEvent[],
  view: string,
  alignment: Alignment
): ViewTimeline {
  const timeline = viewTimeline(events, view);
  return alignment.state === "unaligned"
    ? { ...timeline, openedAt: 0, closedAt: null, cursors: [] }
    : timeline;
}

/** How long unaligned recordings play: to the end of the last one, on the recordings' clock. */
export function recordingsEnd(indexes: readonly Pick<ReplayIndex, "blocks">[]) {
  return Math.ceil(Math.max(0, ...indexes.flatMap((index) => index.blocks.map((b) => b.t.last))));
}
