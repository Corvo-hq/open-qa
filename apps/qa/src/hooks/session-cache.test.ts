import { describe, expect, it } from "vitest";
import { SessionCache } from "./session-cache.ts";

describe("hook session cache", () => {
  it("reuses a live session for the same target and account, with detached values", async () => {
    let logins = 0;
    const cache = new SessionCache(() => 1000, null);
    const login = async () => {
      logins++;
      return {
        expiresAt: 3_600_000,
        storageState: { cookies: [{ value: "session-value" }], origins: [] },
      };
    };
    const first = await cache.getOrCreate(
      "https://staging.example.test/path",
      "qa@example.test",
      login
    );
    first.storageState.cookies = [];
    expect(
      (await cache.getOrCreate("https://staging.example.test", "qa@example.test", login))
        .storageState.cookies
    ).toHaveLength(1);
    expect(logins).toBe(1);
    await cache.getOrCreate("https://other.example.test", "qa@example.test", login);
    await cache.getOrCreate("https://staging.example.test", "other@example.test", login);
    expect(logins).toBe(3);
  });

  it("refreshes expired and invalidated sessions and does not cache failed or canceled logins", async () => {
    let now = 1000;
    let logins = 0;
    const cache = new SessionCache(() => now, null);
    const login = async () => {
      logins++;
      return { expiresAt: now + 3_600_000, storageState: { cookies: [] } };
    };
    await cache.getOrCreate("https://example.test", "qa@example.test", login);
    now += 3_600_000;
    await cache.getOrCreate("https://example.test", "qa@example.test", login);
    expect(logins).toBe(2);
    await cache.invalidate("https://example.test", "qa@example.test");
    await expect(
      cache.getOrCreate("https://example.test", "qa@example.test", async () => {
        throw new Error("Login failed");
      })
    ).rejects.toThrow("Login failed");
    const controller = new AbortController();
    await expect(
      cache.getOrCreate(
        "https://example.test",
        "qa@example.test",
        async () => {
          controller.abort();
          return login();
        },
        controller.signal
      )
    ).rejects.toThrow();
    await cache.getOrCreate("https://example.test", "qa@example.test", login);
    expect(logins).toBe(4);
  });

  it("refreshes near-expiry and server-revoked sessions", async () => {
    let now = 1000;
    let logins = 0;
    const cache = new SessionCache(() => now, null);
    const login = async () => ({
      expiresAt: now + 3_600_000,
      storageState: { generation: ++logins },
    });
    await cache.getOrCreate("https://example.test", "qa@example.test", login);
    now += 3_600_000 - 5 * 60_000;
    await cache.getOrCreate("https://example.test", "qa@example.test", login);
    expect(logins).toBe(2);
    await cache.getOrCreate(
      "https://example.test",
      "qa@example.test",
      login,
      undefined,
      async () => false
    );
    expect(logins).toBe(3);
  });

  it("rejects a loader's already expired session and honors cancellation on a cache hit", async () => {
    const cache = new SessionCache(() => 1000, null);
    await expect(
      cache.getOrCreate("https://example.test", "qa@example.test", async () => ({
        expiresAt: 1000,
        storageState: {},
      }))
    ).rejects.toThrow("expired session");
    let logins = 0;
    const login = async () => {
      logins++;
      return { expiresAt: 3_600_000, storageState: {} };
    };
    await cache.getOrCreate("https://example.test", "qa@example.test", login);
    await expect(
      cache.getOrCreate("https://example.test", "qa@example.test", login, AbortSignal.abort())
    ).rejects.toThrow();
    expect(logins).toBe(1);
  });
});
