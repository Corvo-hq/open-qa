import type { StageClient } from "./ports";
import type { StageClockSync } from "./protocol";

const SAMPLES = 5;
const SAMPLING_MS = 2000;
// Good enough to stop early: well under the 100 ms the recorder batches changes for.
const GOOD_ERROR_MS = 10;

/**
 * Where the stage's clock is on the run's. The stage counts from its own start, which is some
 * time after the run's and on another machine when the stage is remote, so only a round trip can
 * tell. It read its clock somewhere between the request and the response: the middle is off by
 * half the round trip at most, so the fastest one decides.
 *
 * Resolves to undefined when the stage does not answer; a run is worth more than its replay ticks.
 */
export async function measureStageClock(
  stage: Pick<StageClient, "health">,
  now: () => number,
  signal: AbortSignal
): Promise<StageClockSync | undefined> {
  let best: StageClockSync | undefined;
  const began = now();
  try {
    for (let sample = 0; sample < SAMPLES && now() - began < SAMPLING_MS; sample++) {
      const sent = now();
      const { t } = await stage.health(signal);
      const error = (now() - sent) / 2;
      // The run's clock can be set back, which says nothing about the stage's.
      if (error < 0 || (best && best.error <= error)) continue;
      best = { offset: Math.round(sent + error - t), error };
      if (error <= GOOD_ERROR_MS) break;
    }
  } catch {
    // What was measured before still holds.
  }
  return best;
}
