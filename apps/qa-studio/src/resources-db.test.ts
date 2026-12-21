import { expect, it } from "vitest";
import { PgResourcesReader } from "./resources-db";

const now = new Date("2026-12-20T12:00:00Z");
function fake(rows: Record<string, unknown[]>, fail = false) {
  const queries: { text: string; values: unknown[] }[] = [];
  const reader = new PgResourcesReader(async (text, values) => {
    queries.push({ text, values });
    if (fail) throw new Error("connection refused");
    if (text.includes("clock_timestamp() AS now")) return { rows: [{ now }] };
    if (text.includes("lease_resources")) return { rows: rows.resources ?? [] };
    return { rows: rows.leases ?? [] };
  });
  return { reader, queries };
}

it("reads the project's inventory and open leases with SELECT only", async () => {
  const { reader, queries } = fake({
    resources: [{ id: "u1", kind: "app-user" }],
    leases: [
      {
        id: "l1",
        run_id: "r1",
        actor: "alice",
        state: "quarantined",
        expires_at: new Date(now.getTime() - 1),
        expired: true,
        allocations: [{ actor: "bob", kind: "app-user", resource: "u1", extra: "x" }],
      },
    ],
  });
  expect(await reader.read("demo")).toEqual({
    now,
    resources: [{ id: "u1", kind: "app-user" }],
    leases: [
      {
        id: "l1",
        runId: "r1",
        state: "quarantined",
        expiresAt: now.getTime() - 1,
        expired: true,
        allocations: [{ actor: "bob", resource: "u1" }],
      },
    ],
  });
  for (const query of queries) {
    expect(query.text.trim()).toMatch(/^SELECT /);
    expect(query.text).not.toMatch(/secret_ref|UPDATE|DELETE|INSERT|\*/i);
  }
  expect(queries.filter((query) => query.values.length).map((query) => query.values)).toEqual([
    ["demo"],
    ["demo"],
  ]);
  // Released leases are history, not holders.
  expect(queries.find((query) => query.text.includes("qa.leases"))?.text).toContain(
    "state IN ('active','quarantined')"
  );
});

it("rejects rows outside the contract and backs off after a failure", async () => {
  const bad = fake({ resources: [{ id: "has space", kind: "app-user" }] });
  await expect(bad.reader.read("demo")).rejects.toThrow();
  const down = fake({}, true);
  await expect(down.reader.read("demo")).rejects.toThrow("connection refused");
  const calls = down.queries.length;
  await expect(down.reader.read("demo")).rejects.toThrow("recently unavailable");
  expect(down.queries).toHaveLength(calls);
});
