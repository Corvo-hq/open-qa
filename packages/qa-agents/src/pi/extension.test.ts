import { createServer } from "node:http";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { qaPiExtension } from "./extension";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});
const tool = { name: "read_screen", description: "Read screen", inputSchema: { type: "object" } };
async function fixture(
  change: (method: string, response: Record<string, unknown>) => unknown,
  sse: boolean
) {
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const { method, id } = JSON.parse(body);
    if (method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const result =
      method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: {},
            serverInfo: { name: "fake", version: "1" },
          }
        : method === "tools/list"
          ? { tools: [tool] }
          : { content: [{ type: "text", text: "screen" }], isError: false };
    const response = JSON.stringify(change(method, { jsonrpc: "2.0", id, result }));
    res.writeHead(200, { "content-type": sse ? "text/event-stream" : "application/json" });
    res.end(sse ? `data: ${response}\n\n` : response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  type Api = Parameters<typeof qaPiExtension>[0];
  const tools: Parameters<Api["registerTool"]>[0][] = [];
  const events: object[] = [];
  await qaPiExtension(
    {
      getActiveTools: () => [],
      setActiveTools() {},
      registerTool: (tool) => tools.push(tool),
      on() {},
    },
    { system: "QA", mcp: { url: `http://127.0.0.1:${address.port}`, token: "fake" } },
    (event) => events.push(event),
    z
  );
  return { tools, events };
}

it.each([false, true])(
  "rejects malformed tool descriptions at the HTTP boundary (SSE=%s)",
  async (sse) => {
    const { tools, events } = await fixture(
      (method, response) =>
        method === "tools/list"
          ? { ...response, result: { tools: [{ ...tool, description: 42 }] } }
          : response,
      sse
    );
    expect(tools).toEqual([]);
    expect(events).toContainEqual({
      type: "qa_error",
      message: "QA Pi tool initialization failed",
    });
  }
);
it.each([false, true])(
  "rejects non-boolean isError instead of treating it as success (SSE=%s)",
  async (sse) => {
    const { tools } = await fixture(
      (method, response) =>
        method === "tools/call"
          ? { ...response, result: { content: [], isError: "true" } }
          : response,
      sse
    );
    expect(tools).toHaveLength(1);
    await expect(tools[0]!.execute("call", {})).rejects.toThrow();
  }
);
it.each([
  null,
  { jsonrpc: "2.0", id: 1, error: "invalid error" },
  { jsonrpc: "2.0", id: 1, result: {}, error: { code: -1, message: "ambiguous" } },
  { jsonrpc: "1.0", id: 1, result: {} },
])("rejects malformed JSON-RPC envelope %j", async (response) => {
  const { tools, events } = await fixture(() => response, false);
  expect(tools).toEqual([]);
  expect(events).toContainEqual({ type: "qa_error", message: "QA Pi tool initialization failed" });
});
it("preserves validated tool error and image content", async () => {
  const result = {
    content: [
      { type: "text", text: "failure" },
      { type: "image", data: "fake-base64", mimeType: "image/png" },
    ],
    isError: true,
  };
  const { tools } = await fixture(
    (method, response) => (method === "tools/call" ? { ...response, result } : response),
    true
  );
  await expect(tools[0]!.execute("call", {})).resolves.toEqual({ ...result, details: {} });
});
