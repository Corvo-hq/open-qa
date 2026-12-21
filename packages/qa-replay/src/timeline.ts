export interface TimeRange {
  start: number;
  end: number;
}
export interface TimelineSegment extends TimeRange {
  displayStart: number;
  displayEnd: number;
  /** A compressed idle range: the agent was thinking and nothing was happening. */
  idle: boolean;
}
/**
 * Maps run time (what the recording and URLs use) to display time (what the progress bar and
 * the playback clock use). Idle ranges longer than `idleMs` play in `idleMs`, continuously.
 */
export interface PlaybackTimeline {
  /** Display duration. */
  duration: number;
  runDuration: number;
  segments: TimelineSegment[];
  toDisplay(t: number): number;
  toRun(d: number): number;
  /** Run milliseconds per display millisecond at run time t. */
  rate(t: number): number;
}
export const IDLE_DISPLAY_MS = 1000;

export function playbackTimeline(
  runDuration: number,
  idle: readonly TimeRange[] = [],
  idleMs: number | null = IDLE_DISPLAY_MS
): PlaybackTimeline {
  const total = Math.max(0, runDuration);
  const ranges =
    idleMs === null
      ? []
      : [...idle]
          .map((r) => ({ start: Math.max(0, r.start), end: Math.min(total, r.end) }))
          .filter((r) => r.end - r.start > idleMs)
          .sort((a, b) => a.start - b.start);
  const segments: TimelineSegment[] = [];
  let run = 0,
    display = 0;
  const push = (end: number, idle: boolean) => {
    if (end <= run) return;
    const length = idle ? idleMs! : end - run;
    segments.push({ start: run, end, displayStart: display, displayEnd: display + length, idle });
    display += length;
    run = end;
  };
  for (const range of ranges) {
    if (range.start < run) continue;
    push(range.start, false);
    push(range.end, true);
  }
  push(total, false);
  if (!segments.length)
    segments.push({ start: 0, end: 0, displayStart: 0, displayEnd: 0, idle: false });
  const find = <K extends "start" | "displayStart">(
    key: K,
    end: "end" | "displayEnd",
    value: number
  ) => {
    let lo = 0,
      hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segments[mid][key] <= value) lo = mid;
      else hi = mid - 1;
    }
    const segment = segments[lo];
    return value > segment[end] && lo < segments.length - 1 ? segments[lo + 1] : segment;
  };
  return {
    duration: display,
    runDuration: total,
    segments,
    toDisplay(t) {
      const value = Math.min(total, Math.max(0, t));
      const s = find("start", "end", value);
      if (s.end === s.start) return s.displayStart;
      return (
        s.displayStart + ((value - s.start) * (s.displayEnd - s.displayStart)) / (s.end - s.start)
      );
    },
    toRun(d) {
      const value = Math.min(display, Math.max(0, d));
      const s = find("displayStart", "displayEnd", value);
      if (s.displayEnd === s.displayStart) return s.start;
      return (
        s.start + ((value - s.displayStart) * (s.end - s.start)) / (s.displayEnd - s.displayStart)
      );
    },
    rate(t) {
      const s = find("start", "end", Math.min(total, Math.max(0, t)));
      return s.idle && s.displayEnd > s.displayStart
        ? (s.end - s.start) / (s.displayEnd - s.displayStart)
        : 1;
    },
  };
}
