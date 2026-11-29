export interface LeaseMaintenance {
  quarantineExpired(): Promise<number>;
  quarantinedCount(): Promise<number>;
}
export type LeaseAlert = {
  projectId: string;
  kind: "leases-quarantined" | "lease-maintenance-failed";
  count?: number;
};
export function startLeaseMaintenance(
  projectId: string,
  pool: LeaseMaintenance,
  alert: (event: LeaseAlert) => Promise<void>,
  intervalMs = 30_000,
  alertIntervalMs = 3_600_000
) {
  if (!Number.isInteger(intervalMs) || intervalMs < 10 || intervalMs > 2147483647)
    throw new Error("Invalid lease maintenance interval");
  if (!Number.isInteger(alertIntervalMs) || alertIntervalMs < 10 || alertIntervalMs > 2147483647)
    throw new Error("Invalid lease alert interval");
  let stopped = false;
  let running: Promise<void> | undefined;
  let lastAlert: { count: number; at: number } | undefined;
  const tick = () => {
    if (stopped) return Promise.resolve();
    if (running) return running;
    running = (async () => {
      try {
        await pool.quarantineExpired();
        const count = await pool.quarantinedCount();
        if (!count) lastAlert = undefined;
        else if (
          !lastAlert ||
          count !== lastAlert.count ||
          Date.now() - lastAlert.at >= alertIntervalMs
        ) {
          console.warn("QA leases quarantined; confirmed stage cleanup is required", {
            projectId,
            count,
          });
          await alert({ projectId, kind: "leases-quarantined", count });
          // Failed deliveries remain eligible for retry on the next sweep.
          lastAlert = { count, at: Date.now() };
        }
      } catch {
        console.error("QA lease maintenance failed", { projectId });
        try {
          await alert({ projectId, kind: "lease-maintenance-failed" });
        } catch {
          console.error("QA lease maintenance alert failed", { projectId });
        }
      }
    })().finally(() => {
      running = undefined;
    });
    return running;
  };
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();
  void tick();
  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
