import { expect, it, vi } from "vitest";
import { replayCacheId, type ReplayCacheDraft } from "@corvo/qa-engine";
import type { PoolClient } from "pg";
import type { QaDatabase } from "../db/database";
import { PgReplayCache } from "./pg-replay-cache";

const draft: ReplayCacheDraft = {
  schemaVersion: 1,
  key: {
    flowKey: "smoke",
    stepHash: "b".repeat(64),
    actor: "visitor",
    targetOriginHash: "c".repeat(64),
  },
  runId: "fake-run",
  step: "open",
  createdAt: 1,
  commands: [],
  postconditions: [{ type: "web.visible", text: "Ready" }],
};
function fixture() {
  const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({
    rows: [] as Record<string, unknown>[],
  }));
  const db = {
    pool: { query },
    transaction: async <T>(operation: (client: PoolClient) => Promise<T>) =>
      operation({ query } as unknown as PoolClient),
  } as unknown as QaDatabase;
  return { query, db, cache: new PgReplayCache(db, "fake-project") };
}
it("locks each project/key in a transaction and appends the next immutable version", async () => {
  const { query, cache } = fixture();
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ version: 3 }] });
  expect((await cache.append(draft)).version).toBe(4);
  expect(query.mock.calls[0]).toEqual([
    expect.stringContaining("pg_advisory_xact_lock"),
    [expect.stringContaining("fake-project")],
  ]);
  const [sql, values] = query.mock.calls[2];
  expect(sql).toContain("INSERT INTO qa.cache_entries");
  expect(values?.slice(0, 3)).toEqual(["fake-project", expect.stringMatching(/^[a-f0-9]{64}$/), 4]);
  expect(JSON.parse(values?.[3] as string)).toEqual({ ...draft, version: 4 });
});
it("reads scoped history/latest and validates stored identity", async () => {
  const { query, cache } = fixture();
  expect(await cache.latest(draft.key)).toBeUndefined();
  query.mockResolvedValueOnce({ rows: [{ entry: { ...draft, version: 1 } }] });
  expect(await cache.history(draft.key)).toEqual([{ ...draft, version: 1 }]);
  expect(query.mock.calls[0][0]).toContain("DESC LIMIT 1");
  expect(query.mock.calls[1][0]).toContain("ASC");
  expect(query.mock.calls.every(([, values]) => values?.[0] === "fake-project")).toBe(true);
  query.mockResolvedValueOnce({
    rows: [{ entry: { ...draft, key: { ...draft.key, actor: "admin" }, version: 1 } }],
  });
  await expect(cache.latest(draft.key)).rejects.toThrow("Invalid replay cache key");
});
it("rejects invalid JSON/text before any database write and propagates failures", async () => {
  const { query, cache } = fixture();
  await expect(cache.append({ ...draft, step: "bad\0step" })).rejects.toThrow("NUL");
  expect(query).not.toHaveBeenCalled();
  query.mockRejectedValueOnce(new Error("Database unavailable"));
  await expect(cache.append(draft)).rejects.toThrow("Database unavailable");
});

it("scopes pending reads and locks approval of only the latest pending version", async () => {
  const { query, cache } = fixture();
  const pending = {
    ...draft,
    version: 2,
    healing: { sourceVersion: 1, mode: "review" as const },
    approval: "pending" as const,
  };
  query.mockResolvedValueOnce({ rows: [{ entry: pending }] });
  expect(await cache.pending(draft.key)).toEqual([pending]);
  expect(query.mock.calls[0]).toEqual([
    expect.stringContaining("DISTINCT ON"),
    ["fake-project", expect.any(String)],
  ]);
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ entry: pending }] });
  expect(await cache.approve(replayCacheId(pending))).toMatchObject({
    version: 2,
    approval: "approved",
  });
  expect(query.mock.calls[1][0]).toContain("pg_advisory_xact_lock");
  expect(query.mock.calls[3]).toEqual([
    expect.stringContaining("UPDATE qa.cache_entries"),
    ["fake-project", expect.any(String), 2, expect.stringContaining('"approved"')],
  ]);
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ entry: pending }] });
  await expect(cache.approve(replayCacheId({ ...pending, version: 1 }))).rejects.toThrow(
    /superseded/
  );
  expect(query.mock.calls.filter(([sql]) => sql.startsWith("UPDATE"))).toHaveLength(1);
});

it("blocks writers during review and rejects healing from a stale source", async () => {
  const { query, cache } = fixture();
  query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
    rows: [{ version: 2, entry: { ...draft, version: 2, approval: "pending" } }],
  });
  await expect(cache.append(draft)).rejects.toThrow(/pending/);
  query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ version: 2, entry: { ...draft, version: 2 } }] });
  await expect(
    cache.append({ ...draft, healing: { sourceVersion: 1, mode: "auto" } })
  ).rejects.toThrow(/superseded/);
  expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT"))).toBe(false);
});
