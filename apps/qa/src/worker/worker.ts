import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { publicId } from "../public-id";
import { JobExecutionError } from "./execution-error";
import type { JobClaim, JobOutcome, JobToken, PgJobQueue } from "./queue";

export interface WorkerOptions {
  queue: PgJobQueue;
  execute: (job: JobClaim, signal: AbortSignal) => Promise<JobOutcome>;
  stopAndRevoke: (job: JobToken) => Promise<void>;
  prune: () => Promise<void>;
  notifyResults?: () => Promise<void>;
  owner?: string;
  concurrency?: number;
  pollMs?: number;
  heartbeatMs?: number;
  maintenanceMs?: number;
  pruneMs?: number;
  onError?: (message: string) => void;
}
export function startQaWorker(options: WorkerOptions) {
  const owner = publicId.parse(options.owner ?? `worker-${randomUUID()}`);
  const concurrency = z
    .number()
    .int()
    .min(1)
    .max(8)
    .parse(options.concurrency ?? 8);
  const pollMs = z
    .number()
    .int()
    .positive()
    .max(1000)
    .parse(options.pollMs ?? 250);
  const heartbeatMs = z
    .number()
    .int()
    .positive()
    .max(15_000)
    .parse(options.heartbeatMs ?? 15_000);
  const maintenanceMs = z
    .number()
    .int()
    .positive()
    .max(1000)
    .parse(options.maintenanceMs ?? 1000);
  const pruneMs = z
    .number()
    .int()
    .positive()
    .max(600_000)
    .parse(options.pruneMs ?? 600_000);
  const stopping = new AbortController();
  const active = new Set<Promise<void>>();
  const report = (message: string) => (options.onError ?? console.error)(message);
  async function execute(job: JobClaim) {
    const running = new AbortController();
    const timerStop = new AbortController();
    let ownershipLost = false;
    const heartbeats = (async () => {
      try {
        while (!timerStop.signal.aborted) {
          await delay(heartbeatMs, undefined, { signal: timerStop.signal });
          try {
            const status = await options.queue.heartbeat(job);
            if (status.cancelled) running.abort(new Error("QA run canceled"));
          } catch {
            ownershipLost = true;
            running.abort(new Error("QA worker ownership unavailable"));
            report("QA worker heartbeat failed; execution fenced");
            return;
          }
        }
      } catch {
        if (!timerStop.signal.aborted) report("QA worker heartbeat timer failed");
      }
    })();
    try {
      const started = await options.queue.start(job);
      const outcome = started
        ? await options.execute(job, running.signal)
        : { verdict: "canceled" as const, cleanupConfirmed: true };
      if (!ownershipLost) await options.queue.finish(job, outcome);
    } catch (error) {
      report("QA worker execution failed");
      if (!ownershipLost) {
        try {
          await options.queue.finish(
            job,
            error instanceof JobExecutionError
              ? error.outcome
              : {
                  verdict: "error",
                  cleanupConfirmed: false,
                  infrastructureFailure: true,
                }
          );
        } catch {
          report("QA worker outcome unavailable; expiry will reconcile");
        }
      }
    } finally {
      timerStop.abort();
      await heartbeats;
    }
  }
  async function repeat(interval: number, action: () => Promise<void>, message: string) {
    while (!stopping.signal.aborted) {
      try {
        await action();
      } catch {
        report(message);
      }
      await delay(interval, undefined, { signal: stopping.signal }).catch(() => {});
    }
  }
  const maintenance = Promise.all([
    repeat(
      maintenanceMs,
      async () => {
        await options.queue.expire();
      },
      "QA worker expiry scan failed"
    ),
    repeat(
      maintenanceMs,
      async () => {
        for (const job of await options.queue.pendingCleanup()) {
          try {
            await options.queue.recover(job, options.stopAndRevoke);
          } catch {
            report("QA worker cleanup unconfirmed; resources remain quarantined");
          }
        }
      },
      "QA worker recovery scan failed"
    ),
    repeat(pruneMs, options.prune, "QA worker orphan cleanup failed"),
    ...(options.notifyResults
      ? [repeat(maintenanceMs, options.notifyResults, "QA result delivery failed")]
      : []),
  ]);
  const done = (async () => {
    try {
      while (!stopping.signal.aborted) {
        if (active.size < concurrency) {
          try {
            const job = await options.queue.claim(owner, concurrency, stopping.signal);
            if (job) {
              // A committed claim racing SIGTERM is drained as well; never leave it stranded.
              const work = execute(job).finally(() => active.delete(work));
              active.add(work);
              continue;
            }
          } catch {
            if (!stopping.signal.aborted) report("QA worker claim failed");
          }
        }
        await delay(pollMs, undefined, { signal: stopping.signal }).catch(() => {});
      }
    } finally {
      await Promise.all(active);
      await maintenance;
    }
  })();
  return {
    owner,
    done,
    stop: () => {
      stopping.abort();
      return done;
    },
  };
}
export function installWorkerSignals(
  worker: ReturnType<typeof startQaWorker>,
  target: Pick<NodeJS.Process, "on" | "off"> = process
) {
  const stop = () => {
    void worker.stop();
  };
  target.on("SIGTERM", stop);
  return () => target.off("SIGTERM", stop);
}
