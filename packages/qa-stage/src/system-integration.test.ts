import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { startStageServer } from "./server";
import { stageConfigSchema } from "./config";
import { TEST_TOKENS } from "./test-stage-client";
import { dbSurface } from "./system-db";

it("filters MCP discovery and dispatch, checks without views, polls and persists complete masked evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qa-system-"));
  const secret = "fake-system-private-token";
  const rows = Array.from({ length: 80 }, (_, n) => ({ n, value: secret }));
  const query = vi.fn(async () => rows);
  const stage = await startStageServer(stageConfigSchema.parse({ ...TEST_TOKENS, port: 0, dir }), {
    redactions: [secret],
    gateway: {
      surfaces: [dbSurface("staging", query)],
      permissions: { alice: ["db_query"], bob: [] },
    },
  });
  const clients: Client[] = [];
  try {
    for (const actor of ["alice", "bob"] as const) {
      const client = new Client({ name: actor, version: "0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${stage.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens[actor]}` } },
        })
      );
    }
    expect((await clients[0]!.listTools()).tools.map((tool) => tool.name)).toContain("db_query");
    expect((await clients[1]!.listTools()).tools.map((tool) => tool.name)).not.toContain(
      "db_query"
    );
    expect(
      (await clients[1]!.callTool({ name: "db_query", arguments: { sql: "SELECT 1" } })).isError
    ).toBe(true);
    expect(
      (await clients[0]!.callTool({ name: "db_query", arguments: { sql: "UPDATE t SET n=0" } }))
        .isError
    ).toBe(true);
    expect(query).not.toHaveBeenCalled();
    const result = await clients[0]!.callTool({
      name: "db_query",
      arguments: { sql: "SELECT * FROM t" },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    query.mockResolvedValueOnce([]);
    const response = await fetch(`${stage.url}/expect`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_TOKENS.conductorToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        actor: "bob",
        condition: { type: "db.row", sql: "SELECT * FROM t", equals: 80, within: "500ms" },
      }),
    });
    expect(response.status).toBe(200);
    const checked = await response.json();
    expect(checked).toMatchObject({ passed: true, evidence: { total: 80 } });
    expect(JSON.stringify(checked)).not.toContain(secret);
    expect(query).toHaveBeenCalledTimes(3);
    const events = (await readFile(join(dir, "events.ndjson"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      events.find((event) => event.kind === "action" && event.data?.total === 80).data.rows
    ).toHaveLength(80);
    expect(
      events.find((event) => event.kind === "expect_result").result.evidence.rows
    ).toHaveLength(80);
    expect(JSON.stringify(events)).not.toContain(secret);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await stage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
