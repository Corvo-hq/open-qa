import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AgentEvent } from "@corvo/qa-engine";
import { PiRuntime } from "./runtime";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZAAAAABJRU5ErkJggg==";
async function listen(server: http.Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test address");
  return `http://127.0.0.1:${address.port}`;
}
async function probe(
  options: {
    tool?: string;
    toolFree?: boolean;
    cost?: string;
    jsonMcp?: boolean;
    rates?: Record<string, number | undefined>;
    deployments?: { model_name: string; model_info: Record<string, unknown> }[];
    modelIds?: (string | undefined)[];
  } = {}
) {
  const calls: string[] = [];
  const mcp = http.createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer fake-stage-key") {
      res.writeHead(401).end();
      return;
    }
    const server = new McpServer({ name: "qa", version: "1" });
    server.registerTool(
      "read_screen",
      { inputSchema: {}, description: "Read the QA screen" },
      async () => {
        calls.push("read_screen");
        return {
          content: [
            { type: "text", text: "screen pixels" },
            { type: "image", mimeType: "image/png", data: png },
          ],
        };
      }
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: options.jsonMcp,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  const mcpUrl = `${await listen(mcp)}/mcp`;
  const requests: Record<string, unknown>[] = [];
  let authorized = true;
  let pricingRequests = 0;
  const backend = http.createServer(async (req, res) => {
    authorized &&= req.headers.authorization === "Bearer fake-provider-key";
    if (req.url === "/v1/model/info") {
      pricingRequests++;
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: options.deployments ?? [
            { model_name: "fake-cheap", model_info: options.rates ?? {} },
          ],
        })
      );
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    requests.push(JSON.parse(raw) as Record<string, unknown>);
    const tool = options.tool ?? "mcp__qa__read_screen";
    const firstCall = requests.length === 1 && !options.toolFree;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      ...(options.cost ? { "x-litellm-response-cost": options.cost } : {}),
      ...(options.modelIds?.[requests.length - 1]
        ? { "x-litellm-model-id": options.modelIds[requests.length - 1]! }
        : {}),
    });
    const send = (delta: object, finish_reason: string | null = null, usage?: object) =>
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: "fake-cheap", choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`
      );
    send({ role: "assistant" });
    send(
      firstCall
        ? {
            tool_calls: [
              {
                index: 0,
                id: "call-1",
                type: "function",
                function: { name: tool, arguments: "{}" },
              },
            ],
          }
        : { content: "done from fake provider" }
    );
    send({}, firstCall ? "tool_calls" : "stop", {
      prompt_tokens: 10,
      completion_tokens: 2,
      total_tokens: 12,
      prompt_tokens_details: { cached_tokens: 3 },
    });
    res.end("data: [DONE]\n\n");
  });
  const baseUrl = `${await listen(backend)}/v1`;
  const root = await mkdtemp(join(tmpdir(), "qa-native-pi-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const command = join(root, "pi");
  const cli = join(
    dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
    "cli.js"
  );
  const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(
    command,
    `#!/bin/sh\nexec ${q(process.execPath)} ${q(cli)} "$@" 2>${q(join(root, "stderr"))}\n`,
    { mode: 0o700 }
  );
  const runtime = new PiRuntime({
    command,
    startupTimeoutMs: 10_000,
    closeGraceMs: 100,
    killGraceMs: 200,
    hostEnv: { PATH: process.env.PATH, HOST_SECRET: "HOST-CONFIG-CANARY" },
  });
  const session = await runtime
    .start({
      actor: "alice",
      system: "QA-SYSTEM-ONLY",
      model: "fake-cheap",
      toolMode: options.toolFree ? "none" : undefined,
      mcp: { url: mcpUrl, token: "fake-stage-key" },
      access: {
        mode: "env",
        env: { OPENAI_API_KEY: "fake-provider-key", OPENAI_BASE_URL: baseUrl },
      },
    })
    .catch(async (error) => {
      throw new Error(`${String(error)}: ${await readFile(join(root, "stderr"), "utf8")}`);
    });
  cleanups.push(() => session.close());
  const events: AgentEvent[] = [];
  for await (const event of session.turn("go", AbortSignal.timeout(10_000))) events.push(event);
  return { requests, calls, events, authorized, pricingRequests };
}
it.each([false, true])(
  "native Pi advertises only QA tools and forwards MCP pixels (JSON=%s)",
  async (jsonMcp) => {
    const p = await probe({ jsonMcp, cost: "0.0001" });
    expect(p.events.at(-1), JSON.stringify(p)).toMatchObject({ reason: "done" });
    expect(p.calls, JSON.stringify(p)).toEqual(["read_screen"]);
    expect(p.requests[0]?.tools).toEqual([
      expect.objectContaining({
        function: expect.objectContaining({ name: "mcp__qa__read_screen" }),
      }),
    ]);
    expect(JSON.stringify(p.requests[0])).toContain("QA-SYSTEM-ONLY");
    expect(JSON.stringify(p.requests)).not.toContain("HOST-CONFIG-CANARY");
    expect(JSON.stringify(p.requests[1])).toContain(`data:image/png;base64,${png}`);
    expect(p.authorized).toBe(true);
    expect(p.events.filter((e) => e.kind === "usage")).toEqual([
      expect.objectContaining({
        inputTokens: 7,
        outputTokens: 2,
        cacheReadTokens: 3,
        costUsd: 0.0001,
      }),
      expect.objectContaining({
        inputTokens: 7,
        outputTokens: 2,
        cacheReadTokens: 3,
        costUsd: 0.0001,
      }),
    ]);
  },
  20_000
);
it("native Pi rejects a forced built-in tool without invoking MCP", async () => {
  const p = await probe({ tool: "bash" });
  expect(p.calls).toEqual([]);
  expect(p.events.at(-1)).toMatchObject({ reason: "error" });
  expect(p.events.some((event) => event.kind === "tool_call")).toBe(false);
}, 20_000);
it("native Pi starts a tool-free session and never fabricates catalog dollars", async () => {
  const p = await probe({ toolFree: true });
  expect(p.requests[0]?.tools ?? []).toEqual([]);
  expect(p.calls).toEqual([]);
  expect(p.events.at(-1), JSON.stringify(p)).toMatchObject({ reason: "done" });
  expect(p.events.filter((e) => e.kind === "usage")).toEqual([
    expect.objectContaining({ inputTokens: 7, outputTokens: 2 }),
  ]);
  expect(p.events.some((e) => "costUsd" in e)).toBe(false);
}, 20_000);

it.each([
  {
    rates: {
      input_cost_per_token: 0.01,
      output_cost_per_token: 0.02,
      cache_read_input_token_cost: 0.001,
    },
    expected: 0.113,
  },
  {
    rates: { input_cost_per_token: 0, output_cost_per_token: 0, cache_read_input_token_cost: 0 },
    expected: 0,
  },
  { rates: { input_cost_per_token: 0.01, output_cost_per_token: 0.02 }, expected: undefined },
])(
  "native Pi uses gateway rates for normalized cache tokens ($expected)",
  async ({ rates, expected }) => {
    const p = await probe({ toolFree: true, rates });
    expect(p.pricingRequests).toBe(1);
    expect(p.authorized).toBe(true);
    expect(p.events.at(-1)).toMatchObject({ reason: "done" });
    const usage = p.events.find((e) => e.kind === "usage");
    if (expected === undefined) expect(usage).toMatchObject({ costUnknown: true });
    else {
      expect(usage).toMatchObject({ costUsd: expect.closeTo(expected, 10) });
      expect(usage).not.toHaveProperty("costUnknown");
    }
  },
  20_000
);
it("native Pi prefers observed header dollars over gateway rates", async () => {
  const p = await probe({
    toolFree: true,
    cost: "0",
    rates: {
      input_cost_per_token: 100,
      output_cost_per_token: 100,
      cache_read_input_token_cost: 100,
    },
  });
  expect(p.events.find((e) => e.kind === "usage")).toMatchObject({ costUsd: 0 });
}, 20_000);

const routedDeployments = [
  {
    model_name: "fake-cheap",
    model_info: {
      id: "priced-deployment",
      input_cost_per_token: 0.01,
      output_cost_per_token: 0.02,
      cache_read_input_token_cost: 0.001,
    },
  },
  { model_name: "fake-cheap", model_info: { id: "unpriced-deployment" } },
];
it.each([
  { modelId: "priced-deployment", expected: 0.113 },
  { modelId: "unpriced-deployment", expected: undefined },
  { modelId: undefined, expected: undefined },
  { modelId: "unknown-deployment", expected: undefined },
])(
  "native Pi resolves routed alias by response deployment id ($modelId)",
  async ({ modelId, expected }) => {
    const p = await probe({
      toolFree: true,
      deployments: routedDeployments,
      modelIds: [modelId],
    });
    expect(p.pricingRequests).toBe(1);
    expect(p.authorized).toBe(true);
    expect(p.events.at(-1)).toMatchObject({ reason: "done" });
    const usage = p.events.find((e) => e.kind === "usage");
    if (expected === undefined) {
      expect(usage).toMatchObject({ costUnknown: true });
      expect(usage).not.toHaveProperty("costUsd");
    } else {
      expect(usage).toMatchObject({ costUsd: expect.closeTo(expected, 10) });
      expect(usage).not.toHaveProperty("costUnknown");
    }
  },
  20_000
);
it.each(["unpriced-deployment", undefined])(
  "native Pi resolves deployment separately for each message (next=%s)",
  async (next) => {
    const p = await probe({
      deployments: routedDeployments,
      modelIds: ["priced-deployment", next],
    });
    expect(p.events.at(-1)).toMatchObject({ reason: "done" });
    const usages = p.events.filter((e) => e.kind === "usage");
    expect(usages).toHaveLength(2);
    expect(usages[0]).toMatchObject({ costUsd: expect.closeTo(0.113, 10) });
    expect(usages[1]).toMatchObject({ costUnknown: true });
    expect(usages[1]).not.toHaveProperty("costUsd");
  },
  20_000
);
it("native Pi still prefers header dollars for an unpriced deployment", async () => {
  const p = await probe({
    toolFree: true,
    deployments: routedDeployments,
    modelIds: ["unpriced-deployment"],
    cost: "0",
  });
  expect(p.events.find((e) => e.kind === "usage")).toMatchObject({ costUsd: 0 });
}, 20_000);
it("native Pi falls back to a unique alias when the response id is not in the snapshot", async () => {
  const p = await probe({
    toolFree: true,
    deployments: [routedDeployments[0]!],
    modelIds: ["unknown-deployment"],
  });
  expect(p.events.find((e) => e.kind === "usage")).toMatchObject({
    costUsd: expect.closeTo(0.113, 10),
  });
}, 20_000);
