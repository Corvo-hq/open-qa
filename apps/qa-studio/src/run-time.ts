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
 * The agent's latest words for the step on screen, up to a minute old. For a view with an `actor`,
 * only that actor's words, whatever step was chosen.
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
      (!actor || n.actor === actor) &&
      (!current ||
        (n.t >= current.seek &&
          (!n.step || n.step === current.id) &&
          (!n.actor || n.actor === current.actor)))
  );
}

type Recording = { view: string | null; actor?: string | null };
type ChosenStep = { id: string; actor: string; status: string; failureView?: string | null };
/**
 * The view to show a step on: `view` when it is the step's actor's own, else that actor's first.
 * For an actor without a recording, `view` stays only if no actor owns it; otherwise null, so
 * another actor's screen never stands in.
 */
export function viewForStep(
  recordings: readonly Recording[],
  step: Pick<ChosenStep, "actor">,
  view: string | null
) {
  const current = recordings.find((r) => r.view === view);
  if (current?.actor === step.actor) return view;
  const own = recordings.find((r) => r.actor === step.actor)?.view;
  return own ?? (current && !current.actor ? view : null);
}
/**
 * The view and step a link opens: what it names, else the failure, else the first view. When its
 * step and view belong to different actors, the step wins and its actor's view opens. A view no
 * actor owns can show any step. With no view to show the step on, `absent` names its actor.
 */
export function linkedSelection(
  recordings: readonly Recording[],
  steps: readonly ChosenStep[],
  link: { t?: number; step?: string; view?: string }
): { view: string | null; step?: string; absent?: string } {
  const find = (view?: string | null) => recordings.find((r) => !!view && r.view === view);
  const failed = steps.find((s) => s.status === "failed");
  const named = find(link.view);
  const base = named ?? find(failed?.failureView) ?? recordings[0];
  const view = base?.view ?? null;
  const shared = !!base && !base.actor;
  const onView = ({ id, actor }: ChosenStep, view: string | null) =>
    view === null ? { step: id, view, absent: actor } : { step: id, view };
  const step = steps.find((s) => s.id === link.step);
  if (step) {
    const keep = shared && (named || (step === failed && find(failed.failureView)));
    return onView(step, keep ? view : viewForStep(recordings, step, view));
  }
  if (link.step || link.t !== undefined || !failed) return { step: link.step, view };
  // Only the view is named: the failure is selected when it can be shown there.
  if (named) return { step: shared || named.actor === failed.actor ? failed.id : undefined, view };
  return onView(failed, find(failed.failureView) ? view : viewForStep(recordings, failed, view));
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
  return e.kind !== "usage" && e.kind !== "stage_clock";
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
