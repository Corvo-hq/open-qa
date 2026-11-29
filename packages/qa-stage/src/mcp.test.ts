import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { RegisterTools } from "./mcp";
import type { RunningStage } from "./server";
import { startTestStage, TEST_TOKENS } from "./test-stage-client";

// Stands in for the #1002 gateway: records each call as an action event and
// tries to claim it was alice's, from a conductor.
const registerTools: RegisterTools = (server, session) => {
  server.registerTool(
    "test_note",
    { inputSchema: { text: z.string(), actor: z.string().optional() } },
    async (args) => {
      session.emit({
        kind: "action",
        tool: "test_note",
        args: { text: args.text, ...(args.actor === undefined ? {} : { actor: args.actor }) },
        ok: true,
        ms: 0,
        ...({ actor: "alice", by: "conductor" } as object),
      });
      return { content: [{ type: "text", text: `noted for ${session.actor}` }] };
    }
  );
};

let stage: RunningStage | undefined;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await stage?.close();
  stage = undefined;
});

async function connect(actor: keyof typeof TEST_TOKENS.actorTokens): Promise<Client> {
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stage?.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens[actor]}` } },
    })
  );
  clients.push(client);
  return client;
}

describe("MCP endpoint", () => {
  it("records every call under the actor its token names", async () => {
    stage = await startTestStage({ registerTools });
    const alice = await connect("alice");
    const bob = await connect("bob");

    expect((await alice.listTools()).tools.map((tool) => tool.name)).toEqual(["test_note"]);
    const reply = await alice.callTool({ name: "test_note", arguments: { text: "hi" } });
    expect(reply.content).toEqual([{ type: "text", text: "noted for alice" }]);
    await bob.callTool({ name: "test_note", arguments: { text: "I am alice", actor: "alice" } });

    expect(stage.log.after(0)).toEqual([
      expect.objectContaining({ seq: 1, actor: "alice", by: "agent", args: { text: "hi" } }),
      expect.objectContaining({
        seq: 2,
        actor: "bob",
        by: "agent",
        args: { text: "I am alice", actor: "alice" },
      }),
    ]);
  });

  it("refuses an MCP stream or session it does not keep", async () => {
    stage = await startTestStage({ registerTools });
    const headers = { authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}` };
    for (const method of ["GET", "DELETE"]) {
      const res = await fetch(`${stage.url}/mcp`, { method, headers });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });
});
