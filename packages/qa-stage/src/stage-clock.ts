import type { Clock } from "@corvo/qa-engine";

// Monotonic milliseconds since the stage started; wall-clock changes never move it.
export function createStageClock(): Clock {
  const start = performance.now();
  return { now: () => Math.floor(performance.now() - start) };
}
