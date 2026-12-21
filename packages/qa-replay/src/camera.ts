import { easeInOut } from "./cursor";
import type { ReplayAction, ReplayPoint } from "./actions";

/** The recorded viewport is scaled by `scale` around the focus point (x, y). */
export interface Camera {
  scale: number;
  x: number;
  y: number;
}
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface CameraOptions {
  /** Zoom in during this many milliseconds before an action starts. */
  lead: number;
  /** Stay zoomed this long after the last action of a sequence ends. */
  hold: number;
  /** Zoom back out over this many milliseconds. */
  out: number;
  /** Actions closer than this stay in one zoomed shot and the camera pans between them. */
  merge: number;
  maxScale: number;
  /** Region kept in view around a point when the target element box is unknown. */
  region: { width: number; height: number };
}
export const CAMERA_DEFAULTS: CameraOptions = {
  lead: 400,
  hold: 700,
  out: 500,
  merge: 900,
  maxScale: 2,
  region: { width: 640, height: 400 },
};
const MARGIN = 120;
const FOCUS_KINDS = new Set(["click", "dblclick", "drag", "type", "press", "select"]);
type Focus = Pick<ReplayAction, "start" | "end" | "point" | "kind" | "seq">;

function targetScale(
  viewport: Box | { width: number; height: number },
  box: Box | undefined,
  o: CameraOptions
) {
  // A box is shown with a margin of context around it on every side.
  const width = Math.max(o.region.width, (box?.width ?? 0) + 2 * MARGIN);
  const height = Math.max(o.region.height, (box?.height ?? 0) + 2 * MARGIN);
  return Math.min(
    o.maxScale,
    Math.max(1, Math.min(viewport.width / width, viewport.height / height))
  );
}
function center(point: ReplayPoint, box: Box | undefined): ReplayPoint {
  return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : point;
}

/** Targeted actions grouped into zoom shots, with the time each shot is on screen. */
export interface CameraShot {
  from: number;
  to: number;
  actions: Focus[];
}
/** Groups actions into shots once, so each frame only looks up the shot at t. */
export function cameraShots(
  actions: readonly Focus[],
  options: Partial<CameraOptions> = {}
): CameraShot[] {
  const o = { ...CAMERA_DEFAULTS, ...options };
  const focus = actions
    .filter((a) => a.point && FOCUS_KINDS.has(a.kind))
    .sort((a, b) => a.start - b.start);
  const shots: CameraShot[] = [];
  for (const action of focus) {
    const shot = shots.at(-1);
    if (shot && action.start - o.lead <= shot.actions.at(-1)!.end + o.hold + o.merge)
      shot.actions.push(action);
    else shots.push({ from: 0, to: 0, actions: [action] });
  }
  for (const shot of shots) {
    shot.from = shot.actions[0].start - o.lead;
    shot.to = shot.actions.at(-1)!.end + o.hold + o.out;
  }
  return shots;
}
/** The shot on screen at t, by binary search over shots in time order. */
export function shotAt(shots: readonly CameraShot[], t: number) {
  let lo = 0,
    hi = shots.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (shots[mid].from <= t) lo = mid + 1;
    else hi = mid;
  }
  const shot = shots[lo - 1];
  return shot && t < shot.to ? shot : undefined;
}

/**
 * Follow-camera state at run time t: zooms in before each targeted action, holds while the agent
 * keeps acting nearby, pans between targets, then returns to the full page. Deterministic in t.
 * Pass shots from `cameraShots` to avoid regrouping the actions on every frame.
 */
export function cameraAt(
  actions: readonly Focus[] | { shots: readonly CameraShot[] },
  t: number,
  viewport: { width: number; height: number },
  boxes: ReadonlyMap<number, Box> = new Map(),
  options: Partial<CameraOptions> = {}
): Camera {
  const o = { ...CAMERA_DEFAULTS, ...options };
  const full = { scale: 1, x: viewport.width / 2, y: viewport.height / 2 };
  const shots = "shots" in actions ? actions.shots : cameraShots(actions, o);
  const shot = shotAt(shots, t)?.actions;
  if (!shot) return full;
  const first = shot[0],
    last = shot.at(-1)!;
  const zoomIn = easeInOut((t - (first.start - o.lead)) / o.lead);
  const zoomOut = easeInOut((t - (last.end + o.hold)) / o.out);
  const amount = zoomIn * (1 - zoomOut);
  if (amount <= 0) return full;
  // Pan from the previous target to the current one just before the current action starts.
  const current = Math.max(
    0,
    shot.findLastIndex((a) => a.start - o.lead <= t)
  );
  const to = shot[current];
  const from = shot[current - 1];
  const toBox = boxes.get(to.seq);
  let target = center(to.point!, toBox);
  let scale = targetScale(viewport, toBox, o);
  if (from) {
    const fromBox = boxes.get(from.seq);
    const pan = Math.min(o.lead, Math.max(0, to.start - from.end));
    const u = pan > 0 ? easeInOut((t - (to.start - pan)) / pan) : 1;
    const a = center(from.point!, fromBox);
    target = { x: a.x + (target.x - a.x) * u, y: a.y + (target.y - a.y) * u };
    const fromScale = targetScale(viewport, fromBox, o);
    scale = fromScale + (scale - fromScale) * u;
  }
  const s = 1 + (scale - 1) * amount;
  const x = full.x + (target.x - full.x) * amount;
  const y = full.y + (target.y - full.y) * amount;
  // Never show space outside the recorded page.
  const halfW = viewport.width / (2 * s),
    halfH = viewport.height / (2 * s);
  return {
    scale: s,
    x: Math.min(viewport.width - halfW, Math.max(halfW, x)),
    y: Math.min(viewport.height - halfH, Math.max(halfH, y)),
  };
}

/** CSS transform (origin top left) for a frame of the recorded viewport size. */
export function cameraTransform(camera: Camera, viewport: { width: number; height: number }) {
  if (camera.scale === 1) return "none";
  const tx = viewport.width / 2 - camera.scale * camera.x;
  const ty = viewport.height / 2 - camera.scale * camera.y;
  return `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${camera.scale.toFixed(4)})`;
}
