import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { tariffs } from "./ledger";
import { startBudgetProxy } from "./proxy";

const price = {
  provider: "openai",
  model: "fixture",
  input_cost_per_token: 0.001,
  output_cost_per_token: 0.001,
  cache_read_input_token_cost: 0.0005,
  cache_creation_input_token_cost: 0.001,
  max_input_tokens: 8,
  max_output_tokens: 100,
};
const key = "synthetic-upstream-key";
const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
async function setup(
  handler: (body: Record<string, unknown>, res: ServerResponse) => void,
  limit = 0.01,
  p = price
) {
  const calls: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    expect(req.headers.authorization ?? req.headers["x-api-key"]).toBe(
      p.provider === "openai" ? "Bearer " + key : key
    );
    expect(req.url).toMatch(/^\/gateway\/(?:responses|chat\/completions|v1\/messages)$/);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    handler(body, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  closes.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/gateway`;
  const openai = p.provider === "openai";
  const proxy = await startBudgetProxy(limit, tariffs(JSON.stringify([p])), [
    {
      mode: "env",
      env: openai
        ? { OPENAI_API_KEY: key, OPENAI_BASE_URL: base }
        : { ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: base },
    },
  ]);
  closes.push(proxy.close);
  const env = proxy.access[0]!.env;
  expect(JSON.stringify(env)).not.toContain(key);
  const url = openai ? env.OPENAI_BASE_URL : env.ANTHROPIC_BASE_URL + "/v1";
  const post = (
    body: Record<string, unknown> = {},
    route = openai ? "responses" : "messages",
    signal?: AbortSignal
  ) =>
    fetch(url + "/" + route, {
      method: "POST",
      headers: { authorization: "Bearer " + (env.OPENAI_API_KEY ?? env.ANTHROPIC_API_KEY) },
      body: JSON.stringify({ model: "fixture", ...body }),
      signal,
    });
  return { proxy, calls, post };
}
const usage = (res: ServerResponse, input: number, output: number) =>
  res.end(
    JSON.stringify({ status: "completed", usage: { input_tokens: input, output_tokens: output } })
  );

it("rejects a $0.25 input reservation against $0.01 without contacting the provider", async () => {
  const { post, calls, proxy } = await setup(() => {}, 0.01, { ...price, max_input_tokens: 250 });
  expect((await post()).status).toBe(402);
  expect(calls).toHaveLength(0);
  expect(proxy.ledger.snapshot()).toEqual({
    limitUsd: 0.01,
    spentUsd: 0,
    reservedUsd: 0,
    blockedRequests: 1,
  });
});
it("admits only one concurrent actor, limits output and reports excess usage in full", async () => {
  let ready!: (res: ServerResponse) => void;
  const first = new Promise<ServerResponse>((resolve) => {
    ready = resolve;
  });
  const { post, proxy, calls } = await setup((_, res) => ready(res));
  const ongoing = post();
  const response = await first;
  expect((await post()).status).toBe(402);
  expect(calls[0]).toMatchObject({ max_output_tokens: 2 });
  usage(response, 3, 12);
  expect((await ongoing).ok).toBe(true);
  expect(proxy.ledger.snapshot().spentUsd).toBe(0.015);
  expect((await post()).status).toBe(402);
});
it("charges each reviewer batch and refuses an image fallback after an unknown charge", async () => {
  const { post, calls, proxy } = await setup((_, res) => {
    if (calls.length === 1) usage(res, 1, 2);
    else res.writeHead(415).end("unsupported image");
  }, 0.013);
  expect((await post({ max_output_tokens: 1 })).ok).toBe(true);
  expect(
    (await post({ input: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] }))
      .status
  ).toBe(400);
  expect((await post({ input: "text-only fallback" })).status).toBe(402);
  expect(calls).toHaveLength(2);
  expect(proxy.ledger.snapshot()).toMatchObject({
    spentUsd: 0.003,
    reservedUsd: 0.01,
    blockedRequests: 1,
  });
});
it("retains a canceled reservation until late authoritative usage arrives", async () => {
  let ready!: (res: ServerResponse) => void;
  const first = new Promise<ServerResponse>((resolve) => {
    ready = resolve;
  });
  const { post, proxy } = await setup((_, res) => ready(res));
  const client = new AbortController();
  const canceled = post({}, "responses", client.signal).catch(() => null);
  const response = await first;
  client.abort();
  await canceled;
  expect((await post()).status).toBe(402);
  usage(response, 1, 1);
  await expect.poll(() => proxy.ledger.snapshot().spentUsd).toBe(0.002);
  expect(proxy.ledger.snapshot().reservedUsd).toBe(0);
});
it("rejects unknown prices, unsafe parameters, hosted tools, and closed proxy connections", async () => {
  const { post, proxy, calls } = await setup(() => {});
  expect(await (await post({ model: "unknown" })).text()).toMatch(/QA_BUDGET_PRICES/);
  for (const body of [
    { n: 2 },
    { tools: [{ type: "web_search" }] },
    { service_tier: "priority" },
    {
      input: [
        {
          type: "additional_tools",
          tools: [{ type: "namespace", tools: [{ type: "web_search" }] }],
        },
      ],
    },
  ])
    expect((await post(body)).status).toBe(400);
  // Revoke the run credential and stop listening.
  await proxy.close();
  await expect(post()).rejects.toThrow();
  expect(calls).toHaveLength(0);
});
it.each([true, false])(
  "reconciles fragmented Anthropic SSE only at message_stop (complete=%s)",
  async (complete) => {
    const { post, proxy } = await setup(
      (_, res) => {
        res.setHeader("content-type", "text/event-stream");
        for (const event of [
          {
            type: "message_start",
            message: { usage: { input_tokens: 2, cache_read_input_tokens: 2, output_tokens: 1 } },
          },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 2 },
          },
          ...(complete ? [{ type: "message_stop" }] : []),
        ]) {
          const line = "data: " + JSON.stringify(event) + "\r\n\r\n";
          res.write(line.slice(0, 8));
          res.write(line.slice(8));
        }
        res.end();
      },
      0.01,
      { ...price, provider: "anthropic" }
    );
    await (await post({ stream: true })).text();
    expect(proxy.ledger.snapshot()).toMatchObject(
      complete ? { spentUsd: 0.005, reservedUsd: 0 } : { spentUsd: 0, reservedUsd: 0.01 }
    );
  }
);
it("reserves one affordable completion token and settles chat-stream cache usage", async () => {
  const { post, calls, proxy } = await setup(
    (_, res) =>
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(
          'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":1}}}\n\ndata: [DONE]\n\n'
        ),
    0.009
  );
  await (await post({ stream: true }, "chat/completions")).text();
  expect(calls[0]).toMatchObject({
    max_completion_tokens: 1,
    stream_options: { include_usage: true },
  });
  expect(proxy.ledger.snapshot()).toMatchObject({ spentUsd: 0.0025, reservedUsd: 0 });
});

it("routes the pinned Codex actor with namespaced MCP tools through the Responses budget", async () => {
  const { CodexRuntime } = await import("@corvo/qa-agents");
  const { startFakeResponses } =
    await import("../../../../packages/qa-agents/src/codex/testing/fake-responses");
  const { startSmokeMcpServer } =
    await import("../../../../packages/qa-agents/scripts/smoke-mcp-server");
  const upstream = await startFakeResponses(
    [{ kind: "message", text: "done" }],
    (auth) => auth === "Bearer " + key
  );
  closes.push(upstream.close);
  const mcp = await startSmokeMcpServer("fake-mcp-token");
  closes.push(mcp.close);
  const proxy = await startBudgetProxy(
    0.01,
    tariffs(JSON.stringify([{ ...price, model: "gpt-5.4" }])),
    [{ mode: "env", env: { OPENAI_API_KEY: key, OPENAI_BASE_URL: upstream.baseUrl } }]
  );
  closes.push(proxy.close);
  const session = await new CodexRuntime().start({
    actor: "visitor",
    access: proxy.access[0],
    system: "Use QA tools.",
    mcp: { url: mcp.url, token: "fake-mcp-token" },
  });
  closes.push(() => session.close());
  const events = [];
  for await (const event of session.turn("Read the page", AbortSignal.timeout(10000)))
    events.push(event);
  expect(events.at(-1)).toMatchObject({ reason: "done" });
  expect(upstream.requests[0]?.body).toMatchObject({ max_output_tokens: 2 });
  expect(proxy.ledger.snapshot().reservedUsd).toBe(0);
});

it("reuses gateway price discovery and rejects a missing alias before forwarding", async () => {
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    seen.push(req.url!);
    expect(req.headers.authorization).toBe("Bearer " + key);
    if (req.url === "/v1/model/info")
      res.end(JSON.stringify({ data: [{ model_name: "fixture", model_info: price }] }));
    else usage(res, 1, 1);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  closes.push(
    () =>
      new Promise((resolve) => {
        upstream.closeAllConnections();
        upstream.close(() => resolve());
      })
  );
  const access = {
    mode: "env" as const,
    env: {
      OPENAI_API_KEY: key,
      OPENAI_BASE_URL: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`,
    },
  };
  const config = (model: string) =>
    tariffs(
      JSON.stringify([
        {
          provider: "openai",
          model,
          pricing: "gateway",
          max_input_tokens: 8,
          max_output_tokens: 8,
        },
      ])
    );
  await expect(startBudgetProxy(0.01, config("unknown"), [access])).rejects.toThrow(
    /unambiguous flat model prices/
  );
  const proxy = await startBudgetProxy(0.01, config("fixture"), [access]);
  closes.push(proxy.close);
  const env = proxy.access[0]!.env;
  const res = await fetch(env.OPENAI_BASE_URL + "/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + env.OPENAI_API_KEY },
    body: JSON.stringify({ model: "fixture" }),
  });
  expect(res.ok).toBe(true);
  expect(proxy.ledger.snapshot().spentUsd).toBe(0.002);
  expect(seen).toEqual(["/v1/model/info", "/v1/model/info", "/v1/responses"]);
});

it("rejects expired attempt credentials before spending", async () => {
  const { post, calls } = await setup(() => {});
  const time = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 3_600_001);
  try {
    expect(await (await post()).text()).toContain("credential expired");
    expect(calls).toHaveLength(0);
  } finally {
    time.mockRestore();
  }
});

it.each(["header", "usage"])(
  "retains an actual gateway charge above the ceiling (%s)",
  async (source) => {
    const { post, proxy } = await setup((_, res) => {
      if (source === "header") res.setHeader("x-litellm-response-cost", "0.25");
      res.end(
        JSON.stringify({
          usage: { input_tokens: 1, output_tokens: 1, ...(source === "usage" && { cost: 0.25 }) },
        })
      );
    });
    expect((await post()).ok).toBe(true);
    expect(proxy.ledger.snapshot()).toMatchObject({ spentUsd: 0.25, reservedUsd: 0 });
    expect((await post()).status).toBe(402);
  }
);

it("bills a native Pi heal call to the same ledger as the actor", async () => {
  const { PiRuntime } = await import("@corvo/qa-agents");
  const { proxy, calls, post } = await setup((_, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.end(
      'data: {"choices":[{"index":0,"delta":{"content":"fixed"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n'
    );
  });
  const session = await new PiRuntime().start({
    actor: "heal",
    system: "Fix the step",
    model: "fixture",
    toolMode: "none",
    mcp: { url: "", token: "" },
    access: proxy.access[0],
  });
  closes.push(() => session.close());
  const events = [];
  for await (const event of session.turn("Repair", AbortSignal.timeout(10000))) events.push(event);
  expect(events.at(-1)).toMatchObject({ reason: "done" });
  expect(calls).toHaveLength(1);
  expect(proxy.ledger.snapshot().spentUsd).toBe(0.003);
  expect((await post()).status).toBe(402);
});

it("rejects a foreign token and never follows an upstream redirect", async () => {
  const secondHop = createServer((_req, res) => {
    secondHop.emit("forwarded");
    res.end();
  });
  const forwarded = vi.fn();
  secondHop.on("forwarded", forwarded);
  secondHop.listen(0, "127.0.0.1");
  await once(secondHop, "listening");
  closes.push(() => new Promise((resolve) => secondHop.close(() => resolve())));
  const { post, proxy, calls } = await setup((_, res) => {
    res
      .writeHead(307, {
        location: `http://127.0.0.1:${(secondHop.address() as { port: number }).port}/responses`,
      })
      .end();
  });
  const endpoint = proxy.access[0]!.env.OPENAI_BASE_URL + "/responses";
  expect(
    (await fetch(endpoint, { method: "POST", headers: { authorization: "Bearer foreign" } })).status
  ).toBe(401);
  expect(calls).toHaveLength(0);
  expect((await post()).status).toBe(502);
  expect(forwarded).not.toHaveBeenCalled();
  expect(proxy.ledger.snapshot().reservedUsd).toBe(0.01);
});

it("stops abandoned upstream generation and keeps the full unresolved charge", async () => {
  let ready!: (res: ServerResponse) => void;
  const connected = new Promise<ServerResponse>((resolve) => {
    ready = resolve;
  });
  const { post, proxy } = await setup((_, res) => ready(res));
  const client = new AbortController();
  const request = post({}, "responses", client.signal).catch(() => null);
  const response = await connected;
  const closed = once(response, "close");
  client.abort();
  await request;
  await closed;
  expect(proxy.ledger.snapshot()).toMatchObject({ spentUsd: 0, reservedUsd: 0.01 });
  expect((await post()).status).toBe(402);
});
