import { expect, it } from "vitest";
import { cameraAt, cameraShots, cameraTransform, shotAt } from "./camera";
import { changedRegions } from "./image-diff";
import { playbackTimeline } from "./timeline";

it("compresses idle ranges into one second and maps both ways continuously", () => {
  // 0–4400 active, 4400–30600 idle (26.2 s), 30600–42000 active.
  const timeline = playbackTimeline(42000, [{ start: 4400, end: 30600 }]);
  expect(timeline.duration).toBe(4400 + 1000 + 11400);
  expect(timeline.segments.map((s) => s.idle)).toEqual([false, true, false]);
  expect(timeline.toDisplay(0)).toBe(0);
  expect(timeline.toDisplay(4400)).toBe(4400);
  expect(timeline.toDisplay(4400 + 13100)).toBe(4900);
  expect(timeline.toDisplay(30600)).toBe(5400);
  expect(timeline.toDisplay(42000)).toBe(16800);
  expect(timeline.toRun(4900)).toBe(17500);
  expect(timeline.toRun(5400)).toBe(30600);
  expect(timeline.toRun(16800)).toBe(42000);
  expect(timeline.rate(10000)).toBeCloseTo(26.2);
  expect(timeline.rate(2000)).toBe(1);
  // Monotonic and round-trips: the progress bar never jumps.
  let previous = -1;
  for (let d = 0; d <= timeline.duration; d += 50) {
    const t = timeline.toRun(d);
    expect(t).toBeGreaterThanOrEqual(previous);
    expect(timeline.toDisplay(t)).toBeCloseTo(d, 6);
    previous = t;
  }
  // Out of range values clamp.
  expect(timeline.toRun(-5)).toBe(0);
  expect(timeline.toDisplay(99999)).toBe(16800);
});

it("shows real time when compression is off and ignores short idle ranges", () => {
  const real = playbackTimeline(42000, [{ start: 4400, end: 30600 }], null);
  expect(real.duration).toBe(42000);
  expect(real.toRun(17500)).toBe(17500);
  const short = playbackTimeline(5000, [{ start: 1000, end: 1800 }]);
  expect(short.duration).toBe(5000);
  expect(playbackTimeline(0).duration).toBe(0);
});

it("zooms in before an action, holds, pans between nearby actions and zooms out", () => {
  const viewport = { width: 1280, height: 800 };
  const actions = [
    { seq: 1, start: 2000, end: 2100, kind: "click" as const, point: { x: 900, y: 600 } },
    { seq: 2, start: 2600, end: 2700, kind: "type" as const, point: { x: 300, y: 200 } },
    { seq: 3, start: 9000, end: 9100, kind: "scroll" as const, point: { x: 10, y: 10 } },
  ];
  expect(cameraAt(actions, 1000, viewport)).toEqual({ scale: 1, x: 640, y: 400 });
  const halfway = cameraAt(actions, 1800, viewport);
  expect(halfway.scale).toBeGreaterThan(1);
  expect(halfway.scale).toBeLessThan(2);
  const zoomed = cameraAt(actions, 2000, viewport);
  expect(zoomed.scale).toBe(2);
  expect(zoomed).toEqual({ scale: 2, x: 900, y: 600 });
  // Panned to the second target before it starts; clamped to the page.
  expect(cameraAt(actions, 2600, viewport)).toEqual({ scale: 2, x: 320, y: 200 });
  // Held after the last action, then back to the full page.
  expect(cameraAt(actions, 3300, viewport).scale).toBe(2);
  expect(cameraAt(actions, 3900, viewport)).toEqual({ scale: 1, x: 640, y: 400 });
  // Scrolls do not zoom.
  expect(cameraAt(actions, 9000, viewport).scale).toBe(1);
  // A large known target box zooms less, keeping a margin around the box.
  const box = new Map([[1, { x: 300, y: 500, width: 800, height: 100 }]]);
  const fitted = cameraAt(actions, 2000, viewport, box);
  expect(fitted.scale).toBeCloseTo(1280 / 1040);
  // Centred on the box, clamped so the zoomed frame stays on the page.
  expect(fitted.x).toBeCloseTo(700);
  expect(fitted.y).toBeCloseTo(800 - 400 / fitted.scale);
  expect(cameraTransform({ scale: 2, x: 900, y: 600 }, viewport)).toBe(
    "translate(-1160.00px, -800.00px) scale(2.0000)"
  );
  expect(cameraTransform({ scale: 1, x: 640, y: 400 }, viewport)).toBe("none");
});

it("finds changed regions between before and after screenshots", () => {
  const width = 48,
    height = 24;
  const before = new Uint8ClampedArray(width * height * 4).fill(255);
  const after = new Uint8ClampedArray(before);
  // Two separate changes: a 6×6 square at (2, 2) and a 10×4 bar at (30, 16).
  const paint = (x0: number, y0: number, w: number, h: number) => {
    for (let y = y0; y < y0 + h; y++)
      for (let x = x0; x < x0 + w; x++) after.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  };
  paint(2, 2, 6, 6);
  paint(30, 16, 10, 4);
  const boxes = changedRegions(before, after, width, height, { cell: 12 });
  expect(boxes).toHaveLength(2);
  expect(boxes).toContainEqual({ x: 0, y: 0, width: 0.25, height: 0.5 });
  expect(boxes).toContainEqual({ x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
  expect(changedRegions(before, before, width, height)).toEqual([]);
  expect(changedRegions(before, after.slice(4), width, height)).toEqual([]);
});

it("groups camera shots once and finds the shot at any time by binary search", () => {
  const viewport = { width: 1280, height: 800 };
  const actions = Array.from({ length: 5000 }, (_, i) => ({
    seq: i + 1,
    // Bursts of three actions 300 ms apart, every 10 s.
    start: Math.floor(i / 3) * 10000 + (i % 3) * 300,
    end: Math.floor(i / 3) * 10000 + (i % 3) * 300 + 100,
    kind: "click" as const,
    point: { x: 100 + (i % 3) * 400, y: 300 },
  }));
  const shots = cameraShots(actions);
  expect(shots).toHaveLength(Math.ceil(5000 / 3));
  expect(shots[1]).toMatchObject({ from: 9600, to: 10000 + 600 + 100 + 700 + 500 });
  expect(shotAt(shots, 9599)).toBeUndefined();
  expect(shotAt(shots, 9600)?.actions.map((a) => a.seq)).toEqual([4, 5, 6]);
  expect(shotAt(shots, 11899)?.actions[0].seq).toBe(4);
  expect(shotAt(shots, 11900)).toBeUndefined();
  // The precomputed form gives exactly what grouping on every call gives.
  for (const t of [0, 450, 1200, 10350, 16660123, 5000 * 4000])
    expect(cameraAt({ shots }, t, viewport)).toEqual(cameraAt(actions, t, viewport));
});
