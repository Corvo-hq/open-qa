// The regressions guarded against cost tens of times their baseline; correct code costs about 1.
export const MAX_SLOWDOWN = 4;

// A call can take under a millisecond, so each side is timed for this long.
const WINDOW_MS = 50;
const RUNS = 3;

// A busy machine slows both sides alike, so a ratio holds where milliseconds would not.
export async function slowdown(work: () => unknown, baseline: () => unknown): Promise<number> {
  let smallest = Infinity;
  for (let i = 0; i < RUNS && smallest >= MAX_SLOWDOWN; i++) {
    const base = await perCall(baseline);
    smallest = Math.min(smallest, (await perCall(work)) / base);
  }
  return smallest;
}

async function perCall(fn: () => unknown): Promise<number> {
  const started = performance.now();
  let calls = 0;
  do {
    await fn();
    calls++;
  } while (performance.now() - started < WINDOW_MS);
  return (performance.now() - started) / calls;
}
