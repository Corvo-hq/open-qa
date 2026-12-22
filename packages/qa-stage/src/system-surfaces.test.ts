import { expect, it, vi } from "vitest";
import { dbSurface, assertSelect } from "./system-db";
import { githubSurface } from "./system-github";
import { logsSurface } from "./system-logs";
import { httpSurface } from "./system-http";
import { ToolGateway } from "./tool-gateway";
import { pageConfigSchema } from "./page-policy";
import type { ActorEventInput } from "./mcp";

const signal = new AbortController().signal;
const context = { actor: "alice", signal };
const policy = pageConfigSchema.parse({
  target: "staging",
  allowedOrigins: ["https://test.local"],
});

it.each([
  "UPDATE t SET a=1",
  "SELECT 1; DELETE FROM t",
  "PRAGMA query_only=OFF",
  "WITH x AS (SELECT 1) DELETE FROM t",
  "SELECT load_extension('x')",
  "SELECT writefile('x','y')",
  "SELECT * FROM t; COMMIT",
  "invalid sql",
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c",
])("rejects unsafe SQL before calling the database: %s", async (sql) => {
  const query = vi.fn(async () => [{ value: 1 }]);
  const surface = dbSurface("staging", query);
  await expect(surface.tools[0]!.execute({ sql }, context)).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
});
it("accepts parsed SELECTs and rejects every DB operation on prod", async () => {
  assertSelect("/* UPDATE */ SELECT 'delete;' AS value");
  assertSelect("WITH x AS (SELECT 1 AS n) SELECT count(*) FROM x");
  const query = vi.fn(async () => [{ value: 1 }]);
  await expect(
    dbSurface("prod", query).tools[0]!.execute({ sql: "SELECT 1" }, context)
  ).rejects.toThrow("prod");
  expect(query).not.toHaveBeenCalled();
});
it("keeps complete results in redacted events and gives agents only 20 rows", async () => {
  const rows = Array.from({ length: 25 }, (_, n) => ({
    n,
    token: "hidden",
    password_digest: "fake digest",
    session_key: "fake session",
  }));
  const surface = dbSurface("staging", async () => rows);
  const events: ActorEventInput[] = [];
  const gateway = new ToolGateway({
    surfaces: [surface],
    clock: { now: Date.now },
    permissions: { alice: ["db_query"] },
  });
  const result = await gateway.call(
    {
      actor: "alice",
      emit: (event) => {
        events.push(event);
        return { ...event, actor: "alice", seq: events.length, t: 0, by: "agent" };
      },
    },
    "db_query",
    { sql: "SELECT * FROM t" }
  );
  expect(result).toMatchObject({ ok: true, data: { truncated: true, total: 25 } });
  const safeRows = rows.map(({ n }) => ({
    n,
    token: "***",
    password_digest: "***",
    session_key: "***",
  }));
  if (result.ok) expect(result.data.rows).toEqual(safeRows.slice(0, 20));
  expect(events[0]).toMatchObject({
    data: { rows: safeRows },
  });
  expect(
    (
      await new ToolGateway({ surfaces: [surface], clock: { now: Date.now } }).call(
        { actor: "alice", emit: vi.fn() },
        "db_query",
        { sql: "SELECT 1" }
      )
    ).ok
  ).toBe(false);
});
it("checks row values and counts without a view or agent tool permission", async () => {
  const surface = dbSurface("staging", async () => [{ n: 2 }]);
  const driver = { signal, emit: vi.fn() };
  expect(
    await surface.expect!(
      { actor: "alice", condition: { type: "db.row", sql: "SELECT 2 AS n", equals: { n: 2 } } },
      driver
    )
  ).toMatchObject({ passed: true });
  expect(
    await surface.expect!(
      { actor: "alice", condition: { type: "db.row", sql: "SELECT 2 AS n", equals: 1 } },
      driver
    )
  ).toMatchObject({ passed: true });
});
it("restricts GitHub requests to allowlisted repositories and GET read endpoints", async () => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json([{ title: "QA change", state: "open", merged_at: null }])
  );
  const surface = githubSurface({ repos: ["test/repo"], token: "private-token" }, fetcher);
  await expect(
    surface.tools[0]!.execute({ repo: "other/repo", kind: "pr" }, context)
  ).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  expect(
    await surface.expect!(
      {
        actor: "alice",
        condition: { type: "github.pr", repo: "test/repo", title_contains: "QA", state: "open" },
      },
      { signal, emit: vi.fn() }
    )
  ).toMatchObject({ passed: true });
  expect(fetcher.mock.calls[0]?.[0]).toBe(
    "https://api.github.com/repos/test/repo/pulls?state=all&per_page=30"
  );
});
it("scopes log queries to the configured project and checks entry contents", async () => {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({
      resourceNames: ["projects/qa-testapp"],
      pageSize: 100,
    });
    return Response.json({ entries: [{ textPayload: "error marker" }] });
  });
  const surface = logsSurface({ project: "qa-testapp", accessToken: "private-token" }, fetcher);
  expect(
    await surface.expect!(
      {
        actor: "alice",
        condition: { type: "logs.entry", filter: "severity=ERROR", contains: "marker" },
      },
      { signal, emit: vi.fn() }
    )
  ).toMatchObject({ passed: true });
});
it("makes read-only HTTP calls, blocks redirect escapes and checks JSON", async () => {
  const fetcher = vi.fn(async () => Response.json({ ready: true }));
  const surface = httpSurface(policy, fetcher);
  expect(
    await surface.expect!(
      {
        actor: "alice",
        condition: { type: "http.json", url: "https://test.local/ready", equals: { ready: true } },
      },
      { signal, emit: vi.fn() }
    )
  ).toMatchObject({ passed: true });
  await expect(
    surface.tools[0]!.execute({ url: "https://other.local", method: "POST" }, context)
  ).rejects.toThrow();
  const redirect = vi.fn(
    async () => new Response(null, { status: 302, headers: { location: "https://other.local" } })
  );
  await expect(
    httpSurface(policy, redirect).tools[0]!.execute({ url: "https://test.local" }, context)
  ).rejects.toThrow();
  expect(redirect).toHaveBeenCalledTimes(1);
});

it("encodes GitHub check refs and refuses redirects", async () => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ check_runs: [] })
  );
  await githubSurface({ repos: ["test/repo"], token: "fake-token" }, fetcher).tools[0]!.execute(
    { repo: "test/repo", kind: "check", ref: "feature/qa" },
    context
  );
  expect(fetcher).toHaveBeenCalledWith(
    "https://api.github.com/repos/test/repo/commits/feature%2Fqa/check-runs?per_page=30",
    expect.objectContaining({ method: "GET", redirect: "error" })
  );
});
it("substitutes HTTP secret headers while masking arguments, results and events", async () => {
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fake-api-token");
    return Response.json({ echoed: "fake-api-token" });
  });
  const events: ActorEventInput[] = [];
  const gateway = new ToolGateway({
    surfaces: [httpSurface(policy, fetcher)],
    clock: { now: Date.now },
    permissions: { alice: ["http_request"] },
    secrets: { apiToken: "fake-api-token" },
  });
  const result = await gateway.call(
    {
      actor: "alice",
      emit: (event) => {
        events.push(event);
        return { ...event, actor: "alice", seq: events.length, t: 0, by: "agent" };
      },
    },
    "http_request",
    { url: "https://test.local", headers: { Authorization: "Bearer {{secrets.apiToken}}" } }
  );
  expect(result.ok).toBe(true);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(JSON.stringify({ result, events })).not.toContain("fake-api-token");
  expect(events[0]).toMatchObject({
    args: { headers: { Authorization: "Bearer ***" } },
    data: { body: JSON.stringify({ echoed: "***" }) },
  });
});
