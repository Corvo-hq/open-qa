import { actionMoment, type ReplayAction, type ReplayPoint } from "./actions";

/** A cursor sample: rrweb pointer data ("native") or an agent action target ("action"). */
export interface TrackPoint extends ReplayPoint {
  t: number;
  source: "native" | "action";
}
export interface Press extends ReplayPoint {
  nodeId?: number;
  t: number;
  kind: "click" | "dblclick";
}
export interface Drag {
  start: number;
  end: number;
  points: ReplayPoint[];
}
export interface CursorTrack {
  points: TrackPoint[];
  presses: Press[];
  drags: Drag[];
}

export const MIN_MOVE_MS = 150;
export const MAX_MOVE_MS = 600;
// Samples closer than this are one real pointer movement; rrweb samples every 20 ms.
const NATIVE_GAP_MS = 250;
// An action whose point a native sample confirms within this window and distance is redundant.
const MATCH_MS = 400;
const MATCH_PX = 40;

/** Movement time for a jump: longer for farther targets, at most MAX_MOVE_MS. */
export function moveDuration(distance: number) {
  return Math.min(MAX_MOVE_MS, Math.max(MIN_MOVE_MS, MIN_MOVE_MS + distance * 0.5));
}
export function easeInOut(u: number) {
  const x = Math.min(1, Math.max(0, u));
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
}
const distance = (a: ReplayPoint, b: ReplayPoint) => Math.hypot(a.x - b.x, a.y - b.y);

// Match in run time, once per view. Give presses inside an action's recorded
// interval priority before using the cursor tolerance for clock skew.
function matchPresses(actions: readonly ReplayAction[], presses: readonly Press[]) {
  const matches = new Map<number, Press>();
  const used = new Set<Press>();
  const ordered = [...presses].sort((a, b) => a.t - b.t);
  for (const padding of [0, MATCH_MS]) {
    for (const action of actions) {
      if (
        !action.point ||
        matches.has(action.seq) ||
        (action.kind !== "click" && action.kind !== "dblclick")
      )
        continue;
      const at = actionMoment(action);
      let best: Press | undefined;
      const last = lastIndexAtOrBefore(ordered, action.end + padding);
      for (let i = last; i >= 0 && ordered[i].t >= action.start - padding; i--) {
        const press = ordered[i];
        if (used.has(press) || press.kind !== action.kind) continue;
        const near = distance(press, action.point) <= MATCH_PX;
        if (padding && !near) continue;
        const bestNear = best && distance(best, action.point) <= MATCH_PX;
        if (
          !best ||
          (near && !bestNear) ||
          (near === bestNear && Math.abs(press.t - at) <= Math.abs(best.t - at))
        )
          best = press;
      }
      if (best) {
        matches.set(action.seq, best);
        used.add(best);
      }
    }
  }
  return matches;
}

/**
 * Merges real rrweb pointer samples with action targets. Real samples win: an action point is
 * kept only where rrweb recorded no pointer near it, as for keyboard and semantic actions.
 */
export function cursorTrack(
  native: readonly TrackPoint[],
  actions: readonly ReplayAction[],
  nativePresses: readonly Press[] = []
): CursorTrack & { actionPresses: ReadonlyMap<number, Press> } {
  const real = [...native].sort((a, b) => a.t - b.t);
  const points: TrackPoint[] = [...real];
  const presses: Press[] = [];
  const drags: Drag[] = [];
  const actionPresses = matchPresses(actions, nativePresses);
  for (const action of actions) {
    if (!action.point) continue;
    const at = actionMoment(action);
    const confirmed = real.some(
      (p) =>
        p.t >= action.start - MATCH_MS &&
        p.t <= action.end + MATCH_MS &&
        distance(p, action.point!) <= MATCH_PX
    );
    if (!confirmed) points.push({ t: at, ...action.point, source: "action" });
    if (action.kind === "click" || action.kind === "dblclick") {
      const pressed = actionPresses.get(action.seq);
      presses.push(
        pressed ? { ...pressed, kind: action.kind } : { t: at, ...action.point, kind: action.kind }
      );
    }
    if (action.kind === "drag") {
      const path = real
        .filter((p) => p.t >= action.start && p.t <= action.end)
        .map(({ x, y }) => ({ x, y }));
      const line = action.to ? [action.point, action.to] : [action.point];
      drags.push({
        start: action.start,
        end: action.end,
        points: path.length > 1 ? path : line,
      });
      if (action.to && !confirmed) points.push({ t: action.end, ...action.to, source: "action" });
    }
  }
  // Native presses without a matching action, such as hook scripts, still show feedback.
  for (const press of nativePresses)
    if (!presses.some((p) => Math.abs(p.t - press.t) <= MATCH_MS && distance(p, press) <= MATCH_PX))
      presses.push(press);
  points.sort((a, b) => a.t - b.t);
  presses.sort((a, b) => a.t - b.t);
  return { points, presses, drags, actionPresses };
}

function lastIndexAtOrBefore<T extends { t: number }>(items: readonly T[], t: number) {
  let lo = 0,
    hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Cursor position at run time t. Dense native samples are followed as recorded; any other jump
 * holds the previous position and then eases into the next one, arriving exactly on time.
 */
export function cursorPosition(points: readonly TrackPoint[], t: number): ReplayPoint | null {
  if (!points.length) return null;
  const i = lastIndexAtOrBefore(points, t);
  if (i < 0) return { x: points[0].x, y: points[0].y };
  const previous = points[i],
    next = points[i + 1];
  if (!next) return { x: previous.x, y: previous.y };
  const span = next.t - previous.t;
  if (previous.source === "native" && next.source === "native" && span <= NATIVE_GAP_MS) {
    const u = span > 0 ? (t - previous.t) / span : 1;
    return { x: previous.x + (next.x - previous.x) * u, y: previous.y + (next.y - previous.y) * u };
  }
  const duration = Math.min(span, moveDuration(distance(previous, next)));
  const start = next.t - duration;
  if (t <= start) return { x: previous.x, y: previous.y };
  const u = easeInOut(duration > 0 ? (t - start) / duration : 1);
  return { x: previous.x + (next.x - previous.x) * u, y: previous.y + (next.y - previous.y) * u };
}

/** How long click rings and drag paths stay on screen. */
export const EFFECT_MS = 800;

/** Click rings and drag paths visible at t, with progress from 0 (new) to 1 (gone). */
export function cursorEffects(track: CursorTrack, t: number) {
  // Presses are in time order: only those in the last EFFECT_MS can show, found by binary search.
  const recent: Press[] = [];
  for (let i = lastIndexAtOrBefore(track.presses, t); i >= 0; i--) {
    if (t - track.presses[i].t >= EFFECT_MS) break;
    recent.unshift(track.presses[i]);
  }
  const ripples = recent.map((p) => ({
    x: p.x,
    y: p.y,
    kind: p.kind,
    progress: (t - p.t) / EFFECT_MS,
  }));
  const drags = track.drags
    .filter((d) => d.start <= t && t - d.end < EFFECT_MS)
    .map((d) => ({
      points: d.points,
      progress: t <= d.end ? 0 : (t - d.end) / EFFECT_MS,
    }));
  const pressed = recent.some((p) => t - p.t < 150);
  return { ripples, drags, pressed };
}
