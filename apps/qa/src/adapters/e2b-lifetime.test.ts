import { afterEach, expect, it, vi } from "vitest";
import { E2bLifetime, E2B_LEASE_MS, E2B_RENEW_MS } from "./e2b-lifetime";
import type { QaSandbox } from "./e2b-client";

afterEach(() => vi.useRealTimers());
function fixture(limitMs = 300_000) {
  vi.useFakeTimers();
  const sandbox: QaSandbox = {
    id: "sandbox",
    endpoint: "https://fake-stage.invalid",
    start: vi.fn(),
    read: vi.fn(),
    setTimeout: vi.fn(async () => {}),
    kill: vi.fn(async () => {}),
  };
  return { sandbox, lifetime: new E2bLifetime(sandbox, limitMs) };
}
it("renews through finalization and stops renewing after idempotent disposal", async () => {
  const { sandbox, lifetime } = fixture();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(sandbox.setTimeout).toHaveBeenCalledTimes(6);
  expect(sandbox.setTimeout).toHaveBeenLastCalledWith(E2B_LEASE_MS);
  await lifetime.dispose();
  await lifetime.dispose();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(sandbox.setTimeout).toHaveBeenCalledTimes(6);
  expect(sandbox.kill).toHaveBeenCalledOnce();
});
it("caps renewals at a monotonic hard deadline despite wall-clock skew", async () => {
  const { sandbox, lifetime } = fixture();
  vi.setSystemTime(Date.now() - 60 * 60_000);
  await vi.advanceTimersByTimeAsync(270_000);
  expect(sandbox.setTimeout).toHaveBeenLastCalledWith(30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(lifetime.dispose()).rejects.toThrow("QA_E2B_TIMEOUT");
  expect(sandbox.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("kills on renewal failure, exposes a safe error and leaves no renewal loop", async () => {
  const { sandbox, lifetime } = fixture();
  vi.mocked(sandbox.setTimeout).mockRejectedValue(new Error("private-provider-response"));
  await vi.advanceTimersByTimeAsync(E2B_RENEW_MS);
  await expect(lifetime.dispose()).rejects.toThrow("QA_E2B_RENEW_FAILED");
  expect(sandbox.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it("reports kill failure without renewing again; the last provider TTL stays finite", async () => {
  const { sandbox, lifetime } = fixture();
  await vi.advanceTimersByTimeAsync(E2B_RENEW_MS);
  vi.mocked(sandbox.kill).mockRejectedValue(new Error("private-provider-response"));
  await expect(lifetime.dispose()).rejects.toThrow("QA_E2B_KILL_FAILED");
  await vi.advanceTimersByTimeAsync(300_000);
  expect(sandbox.setTimeout).toHaveBeenCalledExactlyOnceWith(E2B_LEASE_MS);
});
it("waits for an in-flight renewal before killing the VM", async () => {
  const { sandbox, lifetime } = fixture();
  let resolve!: () => void;
  vi.mocked(sandbox.setTimeout).mockImplementation(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      })
  );
  await vi.advanceTimersByTimeAsync(E2B_RENEW_MS);
  const disposing = lifetime.dispose();
  expect(sandbox.kill).not.toHaveBeenCalled();
  resolve();
  await disposing;
  expect(sandbox.kill).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
