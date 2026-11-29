import { afterEach, expect, it, vi } from "vitest";
import { startLeaseMaintenance } from "./maintenance";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("quarantines on startup and schedule, retries alerts and stops without recovering resources", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const quarantineExpired = vi.fn().mockResolvedValueOnce(2).mockResolvedValue(0);
  const quarantinedCount = vi.fn().mockResolvedValue(2);
  const alert = vi
    .fn()
    .mockRejectedValueOnce(new Error("fake backend secret"))
    .mockResolvedValue(undefined);
  const maintenance = startLeaseMaintenance(
    "demo",
    { quarantineExpired, quarantinedCount },
    alert,
    100
  );
  await maintenance.tick();
  expect(alert).toHaveBeenCalledWith({ projectId: "demo", kind: "lease-maintenance-failed" });
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenLastCalledWith({
    projectId: "demo",
    kind: "leases-quarantined",
    count: 2,
  });
  await vi.advanceTimersByTimeAsync(100);
  expect(quarantineExpired).toHaveBeenCalledTimes(3);
  expect(alert).toHaveBeenCalledTimes(3);
  quarantinedCount.mockResolvedValue(0);
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenCalledTimes(3);
  await maintenance.stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(quarantineExpired).toHaveBeenCalledTimes(4);
});
it("does not overlap sweeps and waits for an in-flight sweep on shutdown", async () => {
  vi.useFakeTimers();
  let finish!: (count: number) => void;
  const quarantineExpired = vi.fn(
    () =>
      new Promise<number>((resolve) => {
        finish = resolve;
      })
  );
  const maintenance = startLeaseMaintenance(
    "demo",
    { quarantineExpired, quarantinedCount: async () => 0 },
    async () => {},
    100
  );
  await vi.advanceTimersByTimeAsync(500);
  expect(quarantineExpired).toHaveBeenCalledOnce();
  let stopped = false;
  const stopping = maintenance.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  finish(0);
  await stopping;
  expect(stopped).toBe(true);
});
it("alerts on persisted quarantine after a restart even without newly expired leases", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const pool = {
    quarantineExpired: vi.fn().mockResolvedValue(0),
    quarantinedCount: vi.fn().mockResolvedValue(3),
  };
  for (let restart = 0; restart < 2; restart++) {
    const alert = vi.fn().mockResolvedValue(undefined);
    const maintenance = startLeaseMaintenance("demo", pool, alert);
    await maintenance.tick();
    expect(alert).toHaveBeenCalledWith({ projectId: "demo", kind: "leases-quarantined", count: 3 });
    await maintenance.stop();
  }
});

it("scans every 30 seconds but repeats unchanged quarantine alerts only after an hour", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const pool = {
    quarantineExpired: vi.fn().mockResolvedValue(0),
    quarantinedCount: vi.fn().mockResolvedValue(3),
  };
  const alert = vi.fn().mockResolvedValue(undefined);
  const maintenance = startLeaseMaintenance("demo", pool, alert);
  await maintenance.tick();
  expect(alert).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(3_600_000 - 1);
  expect(pool.quarantineExpired).toHaveBeenCalledTimes(120);
  expect(alert).toHaveBeenCalledOnce();
  expect(console.warn).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(alert).toHaveBeenCalledTimes(2);
  expect(console.warn).toHaveBeenCalledTimes(2);
  await maintenance.stop();
});
it("alerts immediately on count changes and new quarantine after recovery, with a separate repeat interval", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const pool = {
    quarantineExpired: vi.fn().mockResolvedValue(0),
    quarantinedCount: vi.fn().mockResolvedValue(3),
  };
  const alert = vi.fn().mockResolvedValue(undefined);
  const maintenance = startLeaseMaintenance("demo", pool, alert, 100, 1000);
  await maintenance.tick();
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenCalledOnce();
  pool.quarantinedCount.mockResolvedValue(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenLastCalledWith({
    projectId: "demo",
    kind: "leases-quarantined",
    count: 4,
  });
  pool.quarantinedCount.mockResolvedValue(2);
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenLastCalledWith({
    projectId: "demo",
    kind: "leases-quarantined",
    count: 2,
  });
  expect(alert).toHaveBeenCalledTimes(3);
  pool.quarantinedCount.mockResolvedValue(0);
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenCalledTimes(3);
  pool.quarantinedCount.mockResolvedValue(2);
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(900);
  expect(alert).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(100);
  expect(alert).toHaveBeenCalledTimes(5);
  await maintenance.stop();
});
