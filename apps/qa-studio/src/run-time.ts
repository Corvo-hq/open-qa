export { replaySelection, REPLAY_BUDGET } from "@corvo/qa-replay";
export function timeLabel(t: number, precise = false) {
  const ms = Math.max(0, Math.floor(t));
  return `${String(Math.floor(ms / 60000)).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}${precise ? `.${String(ms % 1000).padStart(3, "0")}` : ""}`;
}
export function parseTime(value: string, duration: number): number | null {
  const match = /^(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(value.trim());
  if (!match) return null;
  const t =
    Number(match[1]) * 60000 + Number(match[2]) * 1000 + Number((match[3] ?? "").padEnd(3, "0"));
  return Number.isSafeInteger(t) && t <= duration ? t : null;
}

type StepSpan = { id: string; actor: string; seek: number; end?: number | null };
const running = (step: StepSpan, time: number) =>
  step.seek <= time && (step.end == null || time <= step.end);
function latest<T extends StepSpan>(steps: readonly T[], actor?: string | null) {
  let best: T | undefined;
  for (const step of steps)
    if (
      !best ||
      step.seek > best.seek ||
      (step.seek === best.seek && step.actor === actor && best.actor !== actor)
    )
      best = step;
  return best;
}
/**
 * The step to show at `time` for the selected recording. Parallel actors run overlapping steps.
 * A recording with an actor shows only that actor's steps: the step of the action on screen
 * (`acting`) while it runs, then the actor's running step, then the actor's latest step; with
 * none, nothing (the actor has no step yet). A recording without an actor shows the acting step,
 * then any running step, then the latest step overall.
 */
export function stepAt(
  steps: readonly StepSpan[],
  time: number,
  actor?: string | null,
  acting?: string | null
) {
  const started = steps.filter((s) => s.seek <= time && (!actor || s.actor === actor));
  const live = started.filter((s) => running(s, time));
  const byAction = acting ? live.find((s) => s.id === acting) : undefined;
  return (byAction ?? latest(live, actor) ?? latest(started, actor))?.id;
}

/**
 * The agent's latest words for the step and actor on screen, up to a minute old. With an `actor`
 * and no step, only that actor's words; never another actor's.
 */
export function narrationAt<T extends { t: number; actor?: string; step?: string }>(
  narration: readonly T[],
  time: number,
  current?: { id: string; actor: string; seek: number },
  actor?: string | null
) {
  return narration.findLast(
    (n) =>
      n.t <= time &&
      time - n.t < 60000 &&
      (current
        ? n.t >= current.seek &&
          (!n.step || n.step === current.id) &&
          (!n.actor || n.actor === current.actor)
        : !actor || n.actor === actor)
  );
}

type ActivityEvent = {
  kind: string;
  t: number;
  ms?: number;
  level?: string;
  status?: number | string;
  error?: string;
};

// Background telemetry can continue throughout an agent's thinking time.
function isPlaybackActivity(e: ActivityEvent) {
  if (e.kind === "network") return !!e.error || (typeof e.status === "number" && e.status >= 400);
  if (e.kind === "console") return e.level === "error" || e.level === "warning";
  return e.kind !== "usage";
}

export function inactivityRanges(events: readonly ActivityEvent[]) {
  if (!events.some((e) => ["action", "expect_result", "agent_text"].includes(e.kind))) return [];
  const spans = events
    .filter(isPlaybackActivity)
    .map((e) => ({
      start: e.kind === "action" ? Math.max(0, e.t - (e.ms ?? 0)) : e.t,
      end: e.t,
    }))
    .sort((a, b) => a.start - b.start);
  const gaps: { start: number; end: number }[] = [];
  let through = spans[0]?.start ?? 0;
  for (const span of spans) {
    if (span.start - through >= 1500) gaps.push({ start: through + 400, end: span.start - 400 });
    through = Math.max(through, span.end);
  }
  return gaps;
}

/**
 * Idle gaps minus the moments the recording shows the page changing: DOM updates, pointer moves,
 * scrolling or navigation the page did on its own while the agent waited. What is left, and at
 * least `min` long, can be played back shortened.
 */
export function quietRanges(
  gaps: readonly { start: number; end: number }[],
  busy: readonly { start: number; end: number }[],
  pad = 300,
  min = 1000
) {
  const blocked = busy
    .map((b) => ({ start: b.start - pad, end: b.end + pad }))
    .sort((a, b) => a.start - b.start);
  const quiet: { start: number; end: number }[] = [];
  for (const gap of gaps) {
    let from = gap.start;
    for (const b of blocked) {
      if (b.end <= from) continue;
      if (b.start >= gap.end) break;
      if (b.start - from >= min) quiet.push({ start: from, end: b.start });
      from = Math.max(from, b.end);
    }
    if (gap.end - from >= min) quiet.push({ start: from, end: gap.end });
  }
  return quiet;
}
