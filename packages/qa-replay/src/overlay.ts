import type { ReplayPoint } from "./actions";
import type { Box, Camera } from "./camera";
import { CURSOR_PATH } from "./multi-view";

/** Everything drawn over a recorded view at one instant, in recorded viewport pixels. */
export interface OverlayFrame {
  cursor: ReplayPoint | null;
  pressed: boolean;
  ripples: { x: number; y: number; kind: "click" | "dblclick"; progress: number }[];
  drags: { points: ReplayPoint[]; progress: number }[];
  label: { text: string; x: number; y: number; anchor: "cursor" | "focus" | "corner" } | null;
  highlight: (Box & { caption: string | null }) | null;
  camera: Camera;
}
export interface OverlayOptions {
  /** Click rings, drag paths, action labels and target highlight. */
  effects: boolean;
  /** Follow camera: zoom in on the target of each action. */
  camera: boolean;
}
export const OVERLAY_DEFAULTS: OverlayOptions = { effects: true, camera: true };

const LIMIT = 32768;
const finite = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= LIMIT;
const point = (value: unknown): ReplayPoint | null => {
  if (!value || typeof value !== "object") return null;
  const { x, y } = value as Record<string, unknown>;
  return finite(x) && finite(y) ? { x, y } : null;
};
const text = (value: unknown, max = 200) =>
  typeof value === "string" ? [...value].slice(0, max).join("") : null;
const unit = (value: unknown) => (finite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** Validates an overlay frame received from another window. Invalid parts are dropped. */
export function parseOverlayFrame(value: unknown): OverlayFrame | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const camera = v.camera as Record<string, unknown> | undefined;
  const scale = camera && finite(camera.scale) ? Math.min(8, Math.max(1, camera.scale)) : 1;
  const focus = point(camera);
  const label = v.label as Record<string, unknown> | null | undefined;
  const labelPoint = point(label);
  const labelText = text(label?.text);
  const highlight = v.highlight as Record<string, unknown> | null | undefined;
  const box =
    highlight &&
    finite(highlight.x) &&
    finite(highlight.y) &&
    finite(highlight.width) &&
    finite(highlight.height) &&
    highlight.width >= 0 &&
    highlight.height >= 0
      ? {
          x: highlight.x,
          y: highlight.y,
          width: highlight.width,
          height: highlight.height,
          caption: text(highlight.caption),
        }
      : null;
  return {
    cursor: point(v.cursor),
    pressed: v.pressed === true,
    ripples: (Array.isArray(v.ripples) ? v.ripples.slice(0, 16) : []).flatMap((r) => {
      const p = point(r);
      const kind = (r as Record<string, unknown>)?.kind === "dblclick" ? "dblclick" : "click";
      return p ? [{ ...p, kind, progress: unit((r as Record<string, unknown>).progress) }] : [];
    }) as OverlayFrame["ripples"],
    drags: (Array.isArray(v.drags) ? v.drags.slice(0, 8) : []).flatMap((d) => {
      const record = d as Record<string, unknown>;
      const points = (Array.isArray(record?.points) ? record.points.slice(0, 512) : []).flatMap(
        (p) => point(p) ?? []
      );
      return points.length ? [{ points, progress: unit(record.progress) }] : [];
    }),
    label:
      labelPoint && labelText
        ? {
            ...labelPoint,
            text: labelText,
            anchor:
              label?.anchor === "focus" || label?.anchor === "corner" ? label.anchor : "cursor",
          }
        : null,
    highlight: box,
    camera: focus && scale > 1 ? { scale, ...focus } : { scale: 1, x: 0, y: 0 },
  };
}

const SVG = "http://www.w3.org/2000/svg";
type Painted = {
  cursor: HTMLElement;
  label: HTMLElement;
  highlight: HTMLElement;
  caption: HTMLElement;
  ripples: HTMLElement[];
  paths: SVGSVGElement;
};
const painted = new WeakMap<HTMLElement, Painted>();

function setup(root: HTMLElement): Painted {
  let parts = painted.get(root);
  if (parts) return parts;
  root.classList.add("open-qa-overlay");
  const paths = document.createElementNS(SVG, "svg");
  paths.classList.add("open-qa-drags");
  const highlight = document.createElement("div");
  highlight.className = "open-qa-highlight";
  const caption = document.createElement("span");
  caption.className = "open-qa-highlight-caption";
  highlight.append(caption);
  const cursor = document.createElement("div");
  cursor.className = "open-qa-cursor";
  const arrow = document.createElementNS(SVG, "svg");
  arrow.setAttribute("viewBox", "0 0 32 32");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", CURSOR_PATH);
  arrow.append(path);
  cursor.append(arrow);
  const label = document.createElement("div");
  label.className = "open-qa-action-label";
  root.append(paths, highlight, cursor, label);
  parts = { cursor, label, highlight, caption, ripples: [], paths };
  painted.set(root, parts);
  return parts;
}

/**
 * Draws a frame into an overlay element that covers the recorded viewport (same coordinates).
 * `scale` is the total on-screen scale of that element so marks keep a constant screen size.
 */
export function paintOverlay(root: HTMLElement, frame: OverlayFrame | null, scale: number) {
  const parts = setup(root);
  const inverse = 1 / (scale > 0 && Number.isFinite(scale) ? scale : 1);
  root.style.setProperty("--oqa-inverse", inverse.toFixed(5));
  const cursor = frame?.cursor;
  parts.cursor.hidden = !cursor;
  if (cursor) {
    parts.cursor.style.left = `${cursor.x}px`;
    parts.cursor.style.top = `${cursor.y}px`;
  }
  parts.cursor.dataset.click = String(!!frame?.pressed);
  const ripples = frame?.ripples ?? [];
  while (parts.ripples.length < ripples.length) {
    const ring = document.createElement("div");
    root.insertBefore(ring, parts.cursor);
    parts.ripples.push(ring);
  }
  parts.ripples.forEach((ring, i) => {
    const ripple = ripples[i];
    ring.hidden = !ripple;
    if (!ripple) return;
    ring.className = "open-qa-ripple";
    ring.dataset.kind = ripple.kind;
    ring.style.left = `${ripple.x}px`;
    ring.style.top = `${ripple.y}px`;
    ring.style.setProperty("--oqa-progress", ripple.progress.toFixed(3));
  });
  parts.paths.replaceChildren(
    ...(frame?.drags ?? []).map((drag) => {
      const group = document.createElementNS(SVG, "g");
      group.style.opacity = String(1 - drag.progress);
      const line = document.createElementNS(SVG, "polyline");
      line.setAttribute("points", drag.points.map((p) => `${p.x},${p.y}`).join(" "));
      const end = drag.points.at(-1)!;
      const dot = document.createElementNS(SVG, "circle");
      dot.setAttribute("cx", String(end.x));
      dot.setAttribute("cy", String(end.y));
      dot.setAttribute("r", String(6 * inverse));
      group.append(line, dot);
      return group;
    })
  );
  const highlight = frame?.highlight;
  parts.highlight.hidden = !highlight;
  if (highlight) {
    Object.assign(parts.highlight.style, {
      left: `${highlight.x}px`,
      top: `${highlight.y}px`,
      width: `${highlight.width}px`,
      height: `${highlight.height}px`,
    });
    parts.caption.hidden = !highlight.caption;
    parts.caption.textContent = highlight.caption ?? "";
  }
  const label = frame?.label;
  parts.label.hidden = !label;
  if (label) {
    parts.label.textContent = label.text;
    parts.label.dataset.anchor = label.anchor;
    parts.label.style.left = `${label.x}px`;
    parts.label.style.top = `${label.y}px`;
  }
}
