import type { StageClient } from "./ports";
import type { StageClock } from "./protocol";

const SAMPLES = 10;
// Good enough to stop early.
const GOOD_ERROR_MS = 10;
// Studio's chapters should be within 100 ms of the page; this leaves half for real delays.
const MAX_ERROR_MS = 50;

/**
 * Where the stage's clock is on the run's. The stage counts from its own start, which is some
 * time after the run's and on another machine when the stage is remote, so only a round trip can
 * tell. It read its clock somewhere between the request and the response, and nothing says where:
 * each trip leaves a range of possible offsets, and the true one is in all of them. What is left
 * after a few trips is the worst error, however lopsided the connection.
 *
 * Always settles, at the latest when `signal` aborts. `now` must never be set back.
 */
export async function measureStageClock(
  stage: Pick<StageClient, "health">,
  now: () => number,
  signal: AbortSignal
): Promise<StageClock> {
  let low = -Infinity;
  let high = Infinity;
  const stopped = new Promise<never>((_, reject) => {
    const stop = () => reject(new Error("Stopped measuring"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  stopped.catch(() => {});
  try {
    for (let trip = 0; trip < SAMPLES && high - low > 2 * GOOD_ERROR_MS; trip++) {
      const sent = now();
      const { t } = await Promise.race([stage.health(signal), stopped]);
      // Both clocks drop the fraction of a millisecond.
      const from = sent - t - 1;
      const to = now() - t + 1;
      if (from > high || to < low) {
        // No offset fits both trips: another stage process answered, with a clock of its own.
        low = from;
        high = to;
      } else {
        low = Math.max(low, from);
        high = Math.min(high, to);
      }
    }
  } catch {
    // What earlier trips left still holds.
  }
  if (low === -Infinity) return { unavailable: "unanswered" };
  const offset = Math.round((low + high) / 2);
  const error = Math.max(high - offset, offset - low);
  return error <= MAX_ERROR_MS ? { offset, error } : { unavailable: "imprecise" };
}
