import { setTimeout as delay } from "node:timers/promises";

/** Start alongside a run, await at shutdown, then perform one final flush after recordStop.
 * Persist each snapshot ID through retries. A failed flush rejects this pump so the
 * conductor can mark durability incomplete, rather than acknowledging lost data.
 */
export async function periodicFlush(
  flush: () => Promise<void>,
  signal: AbortSignal,
  intervalMs = 30000
): Promise<void> {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1)
    throw new Error("Invalid flush interval");
  while (!signal.aborted) {
    await flush();
    try {
      await delay(intervalMs, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
