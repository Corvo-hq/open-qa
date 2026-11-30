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
