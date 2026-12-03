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

export function stepAt(
  steps: readonly { id: string; actor: string; seek: number }[],
  time: number,
  actor?: string | null
) {
  let latest: (typeof steps)[number] | undefined;
  for (const step of steps) {
    if (step.seek > time) continue;
    if (
      !latest ||
      step.seek > latest.seek ||
      (step.seek === latest.seek && step.actor === actor && latest.actor !== actor)
    )
      latest = step;
  }
  return latest?.id;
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
