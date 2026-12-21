import type { RunEvent } from "@corvo/qa-engine/protocol";
import { describeCheck, runText } from "./run-steps";

export type MarkerKind =
  | "expect"
  | "judge"
  | "inconclusive"
  | "console"
  | "network"
  | "page_error"
  | "page_crash";
/**
 * A problem at one instant of the run, shown as a red dot on the progress bar. A review the judge
 * could not decide is a hollow dot: it is not a failure, but someone should look.
 */
export type RunMarker = {
  t: number;
  kind: MarkerKind;
  label: string;
  view?: string;
  step?: string;
};

const MAX_MARKERS = 500;
const clip = (text: string, max = 160) =>
  [...text].length > max ? [...text].slice(0, max - 1).join("") + "…" : text;

function urlLabel(value: string) {
  try {
    const url = new URL(value);
    return url.host + url.pathname;
  } catch {
    return "request";
  }
}

/** Failed checks, failed reviews, console errors, HTTP 4xx/5xx or failed requests, page errors. */
export function errorMarkers(events: readonly RunEvent[]): RunMarker[] {
  const markers: RunMarker[] = [];
  for (const e of events) {
    if (markers.length >= MAX_MARKERS) break;
    let marker: Omit<RunMarker, "t" | "view" | "step"> | undefined;
    switch (e.kind) {
      case "expect_result":
        if (!e.result.passed)
          marker = {
            kind: "expect",
            label:
              "Check failed: " +
              describeCheck(e.condition) +
              (e.result.reason ? ". " + runText(e.result.reason) : ""),
          };
        break;
      case "judge_result":
        if (e.result.verdict !== "passed")
          marker = {
            kind: e.result.verdict === "failed" ? "judge" : "inconclusive",
            label:
              (e.result.verdict === "failed" ? "Review failed: " : "Review inconclusive: ") +
              runText(e.condition) +
              (e.result.reason ? ". " + runText(e.result.reason) : ""),
          };
        break;
      case "console":
        if (e.level === "error")
          marker = { kind: "console", label: "Console error: " + runText(e.text) };
        break;
      case "network":
        if (e.error || (e.status !== undefined && e.status >= 400))
          marker = {
            kind: "network",
            label: `${runText(e.method)} ${e.status ?? "failed"} ${runText(urlLabel(e.url))}`,
          };
        break;
      case "page_error":
        marker = { kind: "page_error", label: "Page error: " + runText(e.message) };
        break;
      case "page_crash":
        marker = { kind: "page_crash", label: "Page crashed" };
        break;
    }
    if (marker)
      markers.push({
        ...marker,
        label: clip(marker.label),
        t: e.t,
        ...(e.view && { view: runText(e.view) }),
        ...(e.step && { step: runText(e.step) }),
      });
  }
  return markers;
}

/**
 * Groups markers that would overlap on the progress bar. `position` maps run time to a
 * percentage; markers closer than `gap` percent share one dot that lists every problem.
 */
export function groupMarkers<T extends { t: number }>(
  markers: readonly T[],
  position: (t: number) => number,
  gap = 0.8
) {
  const groups: { left: number; t: number; items: T[] }[] = [];
  for (const marker of [...markers].sort((a, b) => a.t - b.t)) {
    const left = position(marker.t);
    const last = groups.at(-1);
    if (last && left - last.left < gap) last.items.push(marker);
    else groups.push({ left, t: marker.t, items: [marker] });
  }
  return groups;
}

/** Chapter spans for the progress bar: one per step, from its start to its end. */
export function chapters(
  steps: readonly { id: string; name: string; seek: number; end: number | null; status: string }[],
  duration: number,
  position: (t: number) => number
) {
  return steps.map((step, i) => {
    const start = Math.min(duration, Math.max(0, step.seek));
    const end = Math.min(duration, Math.max(start, step.end ?? duration));
    return {
      id: step.id,
      index: i,
      name: step.name,
      status: step.status,
      start,
      end,
      /** False while the step is still running: its span reaches the end of the run. */
      ended: step.end !== null,
      left: position(start),
      width: Math.max(0, position(end) - position(start)),
    };
  });
}
type Chapter = ReturnType<typeof chapters>[number];

/** A step boundary on the progress bar: every step starts, and finished steps also end. */
export type StepTick = {
  t: number;
  left: number;
  edge: "start" | "end";
  id: string;
  index: number;
  name: string;
  status: string;
};
export function stepTicks(list: readonly Chapter[]): StepTick[] {
  return list
    .flatMap((c) => {
      const base = { id: c.id, index: c.index, name: c.name, status: c.status };
      const start: StepTick = { ...base, t: c.start, left: c.left, edge: "start" };
      return c.ended
        ? [start, { ...base, t: c.end, left: c.left + c.width, edge: "end" as const }]
        : [start];
    })
    .sort(
      (a, b) => a.t - b.t || (a.edge === b.edge ? a.index - b.index : a.edge === "end" ? -1 : 1)
    );
}
/** Steps running at run time t; none between steps. Parallel steps can overlap. */
export function stepsAt(list: readonly Chapter[], t: number) {
  return list.filter((c) => c.start <= t && t <= c.end);
}
/** The tick or marker nearest `t` within `near` display milliseconds, for hover and clicks. */
export function snapTarget(
  ticks: readonly StepTick[],
  markers: readonly { t: number }[],
  toDisplay: (t: number) => number,
  display: number,
  near: number
): { t: number; step?: string } | undefined {
  let best = near,
    snap: { t: number; step?: string } | undefined;
  for (const tick of ticks) {
    const delta = Math.abs(toDisplay(tick.t) - display);
    if (delta <= best) {
      best = delta;
      snap = tick.edge === "start" ? { t: tick.t, step: tick.id } : { t: tick.t };
    }
  }
  for (const marker of markers) {
    const delta = Math.abs(toDisplay(marker.t) - display);
    if (delta <= best) {
      best = delta;
      snap = { t: marker.t };
    }
  }
  return snap;
}

export const MISSING_LABELS: Record<string, string> = {
  canvas: "Canvas content was not recorded",
  "cross-origin-iframe": "Cross-origin iframe content was not recorded",
  "page-crash": "The page crashed; nothing was recorded until it loaded again",
  "unflushed-tail": "The last moments before the page closed or navigated were not saved",
  "resource-limit": "The recording reached its size limit; parts were dropped",
  "recording-failed": "Recording failed for this part",
};
