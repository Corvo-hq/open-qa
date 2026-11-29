import { expect, it, vi } from "vitest";
import type { ReplayCache } from "@corvo/qa-engine";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayCacheId } from "@corvo/qa-engine";
import { FileReplayCache } from "./adapters/file-replay-cache";
import { cacheCommand, cacheHandler } from "./cache-command";

it("authenticates review reads and approvals and rejects cross-origin or stale approvals", async () => {
  const token = "fake-loopback-review-token-1234567890";
  const cache = {
    pending: vi.fn(async () => []),
    approve: vi.fn(async () => {
      throw new Error("fake-private-database-string");
    }),
  } as unknown as ReplayCache;
  const handler = cacheHandler(cache, token);
  expect((await handler(new Request("http://127.0.0.1/cache/pending"))).status).toBe(401);
  const headers = { authorization: `Bearer ${token}` };
  expect(
    await (await handler(new Request("http://127.0.0.1/cache/pending", { headers }))).json()
  ).toEqual([]);
  expect(
    (
      await handler(
        new Request("http://127.0.0.1/cache/id/approve", {
          method: "POST",
          headers: { ...headers, origin: "https://example.test" },
        })
      )
    ).status
  ).toBe(403);
  expect(cache.approve).not.toHaveBeenCalled();
  const result = await handler(
    new Request("http://127.0.0.1/cache/id/approve", { method: "POST", headers })
  );
  expect(result.status).toBe(409);
  expect(await result.text()).not.toContain("fake-private-database-string");
});

it.each(["cli", "loopback"] as const)(
  "rejects local pending versions via %s and restores the old version",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "qa-cache-reject-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const cache = new FileReplayCache(root);
      const entry = await cache.append({
        schemaVersion: 1,
        key: {
          flowKey: "reject",
          stepHash: "a".repeat(64),
          actor: "visitor",
          targetOriginHash: "b".repeat(64),
        },
        runId: "run-1",
        step: "login",
        createdAt: 1,
        commands: [],
        postconditions: [{ type: "web.visible", text: "Ready" }],
      });
      const { version: _version, ...draft } = entry;
      const pending = await cache.append({
        ...draft,
        approval: "pending",
        healing: { sourceVersion: 1, mode: "review" },
      });
      const id = replayCacheId(pending);
      if (mode === "cli") {
        expect(await cacheCommand("reject", { root, id })).toBe(0);
        expect(log).toHaveBeenCalledWith(`Rejected ${id}`);
      } else {
        const token = "fake-loopback-review-token-1234567890";
        const handler = cacheHandler(cache, token);
        const url = `http://127.0.0.1/cache/${id}/reject`;
        expect((await handler(new Request(url, { method: "POST" }))).status).toBe(401);
        expect(
          (
            await handler(
              new Request(url, {
                method: "POST",
                headers: { authorization: `Bearer ${token}`, origin: "https://example.test" },
              })
            )
          ).status
        ).toBe(403);
        const request = () =>
          new Request(url, { method: "POST", headers: { authorization: `Bearer ${token}` } });
        expect((await handler(request())).status).toBe(200);
        expect((await handler(request())).status).toBe(409);
      }
      expect(await cache.pending()).toEqual([]);
      expect((await cache.latest(entry.key))?.version).toBe(1);
    } finally {
      log.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }
);
