import { expect, it } from "vitest";
import { databaseSecrets, PgResourcesReader, resourcesDbReader } from "./resources-db";

// apps/qa/src/db/postgres.test.ts runs the same SQL on a real PostgreSQL with DbLeasePool.
const now = new Date("2026-12-20T12:00:00Z");
const free = {
  run_id: null,
  state: null,
  expires_at: null,
  expired: null,
  actor: null,
  held_as: null,
};
const spend = {
  runs: "3",
  metered_usd: 0.25,
  metered_runs: "1",
  cost_unknown_runs: "0",
  unmetered_runs: "1",
  no_usage_runs: "1",
  stopped_at_budget: "0",
  actions: 12,
  minutes: 1.5,
  shared_unsettled: "1",
};
function fake(rows: { resources?: unknown[]; spend?: unknown }, fail = "") {
  const queries: { text: string; values: unknown[] }[] = [];
  const reader = new PgResourcesReader(async (text, values) => {
    queries.push({ text, values });
    if (fail && text.includes(fail)) throw new Error("connection refused");
    if (text.includes("qa.runs")) return { rows: [rows.spend ?? spend] };
    return { rows: rows.resources ?? [] };
  });
  return { reader, queries };
}
const local = { settled: ["done"], unsettled: ["open"] };

it("reads the project's inventory and spend with SELECT only", async () => {
  const { reader, queries } = fake({
    resources: [
      {
        id: "alias",
        kind: "app-user",
        run_id: "r1",
        state: "quarantined",
        expires_at: new Date(now.getTime() - 1),
        expired: true,
        actor: "bob",
        held_as: "main",
      },
      { id: "u2", kind: "app-user", ...free },
    ],
  });
  expect(await reader.inventory("demo")).toEqual({
    truncated: false,
    resources: [
      {
        id: "alias",
        kind: "app-user",
        claim: {
          runId: "r1",
          state: "quarantined",
          expiresAt: now.getTime() - 1,
          expired: true,
          actor: "bob",
          heldAs: "main",
        },
      },
      { id: "u2", kind: "app-user", claim: null },
    ],
  });
  expect(await reader.spend("demo", 1000, local)).toMatchObject({ runs: 3, sharedUnsettled: 1 });
  for (const query of queries) {
    expect(query.text.trim()).toMatch(/^(SELECT|WITH recent AS \(\s+SELECT) /);
    expect(query.text).not.toMatch(/secret_ref|UPDATE|DELETE|INSERT|SELECT \*/i);
  }
  expect(queries.map((query) => query.values)).toEqual([
    ["demo"],
    ["demo", 1000, ["done"], ["open"]],
  ]);
});

it("says when the inventory has more resources than one read returns", async () => {
  const resources = Array.from({ length: 10_001 }, (_, index) => ({
    id: `u${index}`,
    kind: "app-user",
    ...free,
  }));
  const cut = await fake({ resources }).reader.inventory("demo");
  expect(cut).toMatchObject({ truncated: true });
  expect(cut.resources).toHaveLength(10_000);
});

it("rejects rows outside the contract and backs off per read after a failure", async () => {
  const bad = fake({ resources: [{ id: "has space", kind: "app-user", ...free }] });
  await expect(bad.reader.inventory("demo")).rejects.toThrow();
  const down = fake({}, "qa.runs");
  await expect(down.reader.spend("demo", 0, local)).rejects.toThrow("connection refused");
  const calls = down.queries.length;
  await expect(down.reader.spend("demo", 0, local)).rejects.toThrow("recently unavailable");
  expect(down.queries).toHaveLength(calls);
  // Spend that cannot be read does not take the inventory down with it.
  expect(await down.reader.inventory("demo")).toMatchObject({ resources: [] });
});

it.each(["not a url", "mysql://db.example.test/qa", "postgres://db.example.test/qa?ssl=false"])(
  "turns refused database settings into a failed read: %s",
  async (url) => {
    const reader = resourcesDbReader(url)!;
    await expect(reader.inventory("demo")).rejects.toThrow("refused");
    await expect(reader.spend("demo", 0, local)).rejects.toThrow("refused");
  }
);

it("names the database password in each form it can be written", () => {
  expect(resourcesDbReader("")).toBeUndefined();
  expect(databaseSecrets("")).toEqual([]);
  expect(databaseSecrets("postgres://qa:p%40ss@db.example.test/qa")).toEqual([
    "postgres://qa:p%40ss@db.example.test/qa",
    "p%40ss",
    "p@ss",
  ]);
  expect(databaseSecrets("postgres://db.example.test/qa?password=other")).toContain("other");
  expect(databaseSecrets("not a url")).toEqual(["not a url"]);
});
