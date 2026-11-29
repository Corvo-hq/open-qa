import { expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { pageToolNames } from "@corvo/qa-engine/protocol";
import { FakeClock } from "@corvo/qa-engine/testing";
import { ToolGateway } from "./tool-gateway";
import { screenTools } from "./screen-tools";
import { webTools } from "./web-tools";
import type { PageViews } from "./page-views";

it("keeps CLI permissions aligned with every registered page tool", async () => {
  const gateway = new ToolGateway({
    clock: new FakeClock(),
    permissions: { alice: pageToolNames },
    surfaces: [
      {
        name: "web",
        tools: [...webTools({} as PageViews), ...screenTools({} as PageViews, "/unused")],
      },
    ],
  });
  const server = new McpServer({ name: "vocabulary", version: "0" });
  gateway.registerTools(server, {
    actor: "alice",
    emit: () => {
      throw new Error("unused");
    },
  });
  const client = new Client({ name: "vocabulary", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
      [...pageToolNames].sort()
    );
  } finally {
    await client.close();
    await server.close();
  }
});
