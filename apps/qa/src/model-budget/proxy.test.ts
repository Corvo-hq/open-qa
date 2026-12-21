import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { tariffs } from "./ledger";
import { startBudgetProxy } from "./proxy";

const price = {
  provider: "openai",
  model: "fixture",
  input_cost_per_token: 0.000004,
  output_cost_per_token: 0.001,
  cache_read_input_token_cost: 0.000002,
  cache_creation_input_token_cost: 0.000004,
  max_input_tokens: 200000,
  max_output_tokens: 100,
  max_image_tokens: 128,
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
  const headers: IncomingHttpHeaders[] = [];
  const server = createServer(async (req, res) => {
    expect(req.headers.authorization ?? req.headers["x-api-key"]).toBe(
      p.provider === "openai" ? "Bearer " + key : key
    );
    expect(req.url).toMatch(/^\/gateway\/(?:responses|chat\/completions|v1\/messages)$/);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(body);
    headers.push(req.headers);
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
  return { proxy, calls, headers, post };
}
const usage = (res: ServerResponse, input: number, output: number) =>
  res.end(
    JSON.stringify({
      status: "completed",
      usage: { input_tokens: input * 250, output_tokens: output },
    })
  );

it("rejects a $0.25 input reservation against $0.01 without contacting the provider", async () => {
  const { post, calls, proxy } = await setup(() => {}, 0.01, {
    ...price,
    input_cost_per_token: 0.000125,
  });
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
  const waiting = post();
  expect(calls[0]).toMatchObject({ max_output_tokens: 2 });
  usage(response, 3, 12);
  expect((await ongoing).ok).toBe(true);
  expect((await waiting).status).toBe(402);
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
  ).toBe(415);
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
  expect(proxy.ledger.snapshot().reservedUsd).toBe(0.01);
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
            message: {
              usage: { input_tokens: 500, cache_read_input_tokens: 500, output_tokens: 1 },
            },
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
          'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":250}}}\n\ndata: [DONE]\n\n'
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
    [
      {
        kind: "call",
        name: "read_screen",
        namespace: "mcp__qa",
        args: {},
        encryptedReasoning: "opaque-fixture",
      },
      { kind: "message", text: "done" },
    ],
    (auth) => auth === "Bearer " + key
  );
  closes.push(upstream.close);
  const mcp = await startSmokeMcpServer(
    "fake-mcp-token",
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAEElEQVR4nGNgGAWjYBTAAAADEAABPywr7AAAAABJRU5ErkJggg=="
  );
  closes.push(mcp.close);
  const proxy = await startBudgetProxy(
    1,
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
  expect(mcp.calls).toEqual(["read_screen"]);
  expect(upstream.requests[1]?.body.input).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "reasoning", encrypted_content: "opaque-fixture" }),
      expect.objectContaining({
        type: "function_call_output",
        output: expect.arrayContaining([expect.objectContaining({ type: "input_image" })]),
      }),
    ])
  );
  expect(upstream.requests[0]?.body).toMatchObject({ max_output_tokens: 100 });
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
          max_input_tokens: 200000,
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
  const { startSmokeMcpServer } =
    await import("../../../../packages/qa-agents/scripts/smoke-mcp-server");
  const mcp = await startSmokeMcpServer("fixture-token");
  closes.push(mcp.close);
  const { proxy, calls } = await setup((_, res) => {
    const tool = calls.length === 1;
    const deltas = tool
      ? [
          {
            tool_calls: [
              {
                index: 0,
                id: "call_fixture",
                type: "function",
                function: { name: "mcp__qa__read_screen", arguments: "{}" },
              },
            ],
          },
        ]
      : [{ content: "fixed" }];
    const stream = [
      ...deltas.map((delta) => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
      {
        choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 500, completion_tokens: 1 },
      },
    ];
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(stream.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n");
  }, 1);
  const session = await new PiRuntime().start({
    actor: "heal",
    system: "Fix the step",
    model: "fixture",

    mcp: { url: mcp.url, token: "fixture-token" },
    access: proxy.access[0],
  });
  closes.push(() => session.close());
  const events = [];
  for await (const event of session.turn("Repair", AbortSignal.timeout(10000))) events.push(event);
  expect(events.at(-1)).toMatchObject({ reason: "done" });
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1]?.messages)).toContain(mcp.number);
  expect(mcp.calls).toEqual(["read_screen"]);
  expect(proxy.ledger.snapshot().spentUsd).toBe(0.006);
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

it.each([
  ["claude-sonnet-5-5", "anthropic", 0.0000025],
  ["claude-opus-5-5", "anthropic", 0.000005],
  ["gpt-5.4", "openai", 0.000005],
] as const)(
  "admits a 120 KB prompt and 1,000 output tokens under $1 for %s",
  async (model, provider, rate) => {
    const { post, calls, proxy } = await setup(
      (_, res) => res.end(JSON.stringify({ usage: { input_tokens: 30_000, output_tokens: 1000 } })),
      1,
      {
        ...price,
        model,
        provider,
        input_cost_per_token: rate,
        cache_creation_input_token_cost: rate,
        output_cost_per_token: 0.00003,
        max_input_tokens: 1_000_000,
        max_output_tokens: 8192,
      }
    );
    const text = "ABC ".repeat(30_000);
    const fields =
      provider === "openai"
        ? { input: text, max_output_tokens: 1000 }
        : { messages: [{ role: "user", content: text }], max_tokens: 1000 };
    expect((await post({ model, ...fields })).ok).toBe(true);
    expect(calls[0]).toMatchObject(fields);
    expect(proxy.ledger.snapshot().spentUsd).toBeCloseTo(rate * 30_000 + 0.03);
  }
);

it("waits for another actor to settle and allows cancellation while waiting", async () => {
  let ready!: (res: ServerResponse) => void;
  const connected = new Promise<ServerResponse>((resolve) => {
    ready = resolve;
  });
  const { post, proxy, calls } = await setup((_, res) => {
    if (calls.length === 1) ready(res);
    else usage(res, 0, 1);
  });
  const reservations = vi.spyOn(proxy.ledger, "reserve");
  const first = post();
  const upstream = await connected;
  const cancel = new AbortController();
  const waiting = post({}, "responses", cancel.signal);
  await expect.poll(() => reservations.mock.calls.length).toBe(2);
  const waitingSignal = reservations.mock.calls[1]![4];
  const admitted = post();
  await expect.poll(() => reservations.mock.calls.length).toBe(3);
  expect(calls).toHaveLength(1);
  cancel.abort();
  await expect(waiting).rejects.toThrow();
  await expect.poll(() => waitingSignal.aborted).toBe(true);
  usage(upstream, 0, 0);
  expect((await first).ok).toBe(true);
  expect((await admitted).ok).toBe(true);
  expect(calls).toHaveLength(2);
  expect(proxy.ledger.snapshot()).toMatchObject({
    spentUsd: 0.001,
    blockedRequests: 0,
    reservedUsd: 0,
  });
});

it.each([400, 401, 404, 429, 529, 500])(
  "preserves upstream HTTP %i and retry timing",
  async (status) => {
    const { post, proxy, calls } = await setup((_, res) =>
      res
        .writeHead(status, { "retry-after": "3", "x-litellm-response-cost": "0" })
        .end("private diagnostics")
    );
    for (let i = 0; i < (status === 500 ? 1 : 3); i++) {
      const response = await post();
      expect(response.status).toBe(status);
      expect(response.headers.get("retry-after")).toBe("3");
      expect(await response.text()).not.toContain("private diagnostics");
    }
    expect(calls).toHaveLength(status === 500 ? 1 : 3);
    expect(proxy.ledger.snapshot()).toMatchObject({
      spentUsd: 0,
      reservedUsd: status === 500 ? 0.01 : 0,
      blockedRequests: 0,
    });
  }
);

it("refunds an unsupported image before a text-only fallback", async () => {
  const { post, calls, proxy } = await setup((_, res) =>
    calls.length === 1 ? res.writeHead(400).end("unsupported image") : usage(res, 1, 1)
  );
  const image = await post({
    input: [
      { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] },
    ],
  });
  expect(image.status).toBe(400);
  expect(await image.text()).toContain("Unsupported images");
  expect((await post({ input: "text only" })).ok).toBe(true);
  expect(proxy.ledger.snapshot()).toMatchObject({ spentUsd: 0.002, reservedUsd: 0 });
});

it("refuses oversized or opaque input before reserving and enforces the thinking minimum", async () => {
  const { post, calls, proxy } = await setup(() => {}, 0.01, {
    ...price,
    provider: "anthropic",
    max_input_tokens: 40_000,
  });
  expect(
    await (await post({ messages: [{ role: "user", content: "a".repeat(600_000) }] })).text()
  ).toMatch(/exceeds max_input_tokens/);
  expect(
    (
      await post({
        messages: [{ content: [{ type: "document", source: { type: "file", file_id: "x" } }] }],
      })
    ).status
  ).toBe(400);
  expect(
    (await post({ thinking: { type: "enabled", budget_tokens: 2 }, max_tokens: 8 })).status
  ).toBe(402);
  expect(calls).toHaveLength(0);
  expect(proxy.ledger.snapshot()).toMatchObject({ blockedRequests: 1, reservedUsd: 0 });
});

it.each([null, { cached_tokens: null }])(
  "accepts nullable chat cache details %#",
  async (details) => {
    const { post, proxy } = await setup((_, res) =>
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: "length" }],
          usage: { prompt_tokens: 250, completion_tokens: 1, prompt_tokens_details: details },
        })
      )
    );
    const response = await post({}, "chat/completions");
    expect(await response.json()).toMatchObject({ choices: [{ finish_reason: "length" }] });
    expect(proxy.ledger.snapshot()).toMatchObject({ spentUsd: 0.002, reservedUsd: 0 });
  }
);

it("relays the terminal truncated stream including message_stop", async () => {
  const data = [
    { type: "message_start", message: { usage: { input_tokens: 250, output_tokens: 0 } } },
    { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ]
    .map((e) => "data: " + JSON.stringify(e) + "\n\n")
    .join("");
  const { post, proxy } = await setup(
    (_, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(data),
    0.01,
    { ...price, provider: "anthropic" }
  );
  expect(await (await post({ stream: true })).text()).toBe(data);
  expect(proxy.ledger.snapshot().spentUsd).toBe(0.003);
});

it("reports tariff field and unit errors and accepts precision at $0.03 per million", () => {
  expect(() => tariffs()).toThrow(/Missing QA_BUDGET_PRICES/);
  expect(() => tariffs("{")).toThrow(/valid JSON/);
  expect(() => tariffs(JSON.stringify([{ ...price, input_cost_per_token: 3 }]))).toThrow(
    /\[0\].*input_cost_per_token.*per token/
  );
  expect(() => tariffs(JSON.stringify([{ ...price, typo: 1 }]))).toThrow(/\[0\].*typo/);
  expect(tariffs(JSON.stringify([{ ...price, input_cost_per_token: 3e-8 }]))[0]).toMatchObject({
    input_cost_per_token: 30,
  });
});

it("runs native Claude Code against loopback Messages with its context edits and beta headers", async () => {
  const { ClaudeCodeRuntime } = await import("@corvo/qa-agents");
  const { startSmokeMcpServer } =
    await import("../../../../packages/qa-agents/scripts/smoke-mcp-server");
  const mcp = await startSmokeMcpServer("fixture-token");
  closes.push(mcp.close);
  const model = "claude-sonnet-4-6";
  const { proxy, calls, headers } = await setup(
    (_, res) => {
      const tool = calls.length === 1;
      if (
        (calls.at(-1)?.thinking as { display?: string })?.display === "updates" &&
        !headers.at(-1)?.["anthropic-beta"]?.includes("thinking-display-updates-2026-08-18")
      ) {
        res.writeHead(400).end();
        return;
      }
      const events = [
        {
          type: "message_start",
          message: {
            id: "msg_fixture",
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 50, output_tokens: 0 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: tool
            ? { type: "tool_use", id: "toolu_fixture", name: "mcp__qa__read_screen", input: {} }
            : { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: tool
            ? { type: "input_json_delta", partial_json: "{}" }
            : { type: "text_delta", text: "Done" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      res
        .writeHead(200, { "content-type": "text/event-stream" })
        .end(
          events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join("")
        );
    },
    1,
    {
      ...price,
      provider: "anthropic",
      model,
      input_cost_per_token: 0.000003,
      output_cost_per_token: 0.000015,
      max_input_tokens: 1_000_000,
      max_output_tokens: 64_000,
    }
  );
  const command = fileURLToPath(
    new URL("../../../../testing/model-cli/claude.mjs", import.meta.url)
  );
  const session = await new ClaudeCodeRuntime({ command }).start({
    actor: "judge",
    model,
    system: "Answer Done.",

    mcp: { url: mcp.url, token: "fixture-token" },
    access: proxy.access[0],
  });
  closes.push(() => session.close());
  const events = [];
  for await (const event of session.turn("Complete the check", AbortSignal.timeout(15_000)))
    events.push(event);
  expect(events.at(-1)).toMatchObject({ reason: "done" });
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1]?.messages)).toContain(mcp.number);
  expect(mcp.calls).toEqual(["read_screen"]);
  expect(headers[0]?.["anthropic-beta"]).toBeTruthy();
  expect(calls[0]?.context_management).toMatchObject({ edits: expect.any(Array) });
  expect(proxy.ledger.snapshot()).toMatchObject({ spentUsd: 0.00033, reservedUsd: 0 });
});

it("keeps Claude out of the installed product workspace bins", () => {
  for (const relative of [
    "../../../../node_modules/.bin/claude",
    "../../../node_modules/.bin/claude",
    "../../node_modules/.bin/claude",
    "../../node_modules/.bin/claude.cmd",
    "../../../../node_modules/.bin/claude.cmd",
  ])
    expect(existsSync(new URL(relative, import.meta.url))).toBe(false);
});
it("explains why HTTP to a non-loopback upstream is rejected", async () => {
  await expect(
    startBudgetProxy(1, tariffs(JSON.stringify([price])), [
      { mode: "env", env: { OPENAI_API_KEY: key, OPENAI_BASE_URL: "http://gateway.internal/v1" } },
    ])
  ).rejects.toThrow(/HTTPS.*HTTP on loopback/);
});

it("refreshes the five-minute deadline on streaming activity", async () => {
  let connected!: (res: ServerResponse) => void;
  const stream = new Promise<ServerResponse>((resolve) => {
    connected = resolve;
  });
  const { post, proxy } = await setup((_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": start\n\n");
    connected(res);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const request = post({ stream: true });
    const upstream = await stream;
    const reader = (await request).body!.getReader();
    await reader.read();
    await vi.advanceTimersByTimeAsync(180_000);
    upstream.write(": heartbeat\n\n");
    await reader.read();
    await vi.advanceTimersByTimeAsync(180_000);
    upstream.end(
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":250,"output_tokens":1}}}\n\n'
    );
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("response.completed");
    expect(proxy.ledger.snapshot()).toMatchObject({ spentUsd: 0.002, reservedUsd: 0 });
  } finally {
    vi.useRealTimers();
  }
});

it("charges tool-schema text in full even when it resembles an encoded image", async () => {
  const { post, calls } = await setup(() => {}, 1, { ...price, max_input_tokens: 10000 });
  expect(
    (
      await post({
        tools: [
          {
            type: "function",
            name: "tool",
            parameters: { example: { type: "image_url", image_url: "z".repeat(20000) } },
          },
        ],
      })
    ).status
  ).toBe(400);
  expect(calls).toHaveLength(0);
});

it.each(["header", "usage", "stream"])(
  "settles a low gateway %s fee at the token price",
  async (source) => {
    const { post, proxy } = await setup((_, res) => {
      const usage = { input_tokens: 2000, output_tokens: 2, cost: 0 };
      if (source === "stream")
        res
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(
            "data: " + JSON.stringify({ type: "response.completed", response: { usage } }) + "\n\n"
          );
      else {
        if (source === "header") res.setHeader("x-litellm-response-cost", "0");
        res.end(JSON.stringify({ usage }));
      }
    });
    expect((await (await post({ stream: source === "stream" })).text()).length).toBeGreaterThan(0);
    expect(proxy.ledger.snapshot().spentUsd).toBe(0.01);
    expect((await post()).status).toBe(402);
  }
);
it("uses a cost-only gateway report when tokens are absent", async () => {
  const { post, proxy } = await setup((_, res) =>
    res.end(JSON.stringify({ usage: { cost: 0.003 } }))
  );
  expect((await post()).ok).toBe(true);
  expect(proxy.ledger.snapshot().spentUsd).toBe(0.003);
});
it("retains starting cache usage through terminal nulls", async () => {
  const { post, proxy } = await setup(
    (_, res) =>
      res.writeHead(200, { "content-type": "text/event-stream" }).end(
        [
          {
            type: "message_start",
            message: {
              usage: { input_tokens: 250, cache_creation_input_tokens: 500, output_tokens: 0 },
            },
          },
          {
            type: "message_delta",
            usage: { input_tokens: null, cache_creation_input_tokens: null, output_tokens: 1 },
          },
          { type: "message_stop" },
        ]
          .map((e) => "data: " + JSON.stringify(e) + "\n\n")
          .join("")
      ),
    0.01,
    { ...price, provider: "anthropic" }
  );
  expect(await (await post({ stream: true })).text()).toContain("message_stop");
  expect(proxy.ledger.snapshot().spentUsd).toBe(0.004);
});
it("reports an incompatible thinking configuration without recording a budget denial", async () => {
  const { post, calls, proxy } = await setup(() => {}, 100, { ...price, provider: "anthropic" });
  const response = await post({
    thinking: { type: "enabled", budget_tokens: 31999 },
    max_tokens: 64000,
  });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("max_output_tokens");
  expect(calls).toHaveLength(0);
  expect(proxy.ledger.snapshot().blockedRequests).toBe(0);
});
it("keeps capacity for another request after an uncertain 500", async () => {
  const { post, proxy, calls } = await setup(
    (_, res) => (calls.length === 1 ? res.writeHead(500).end() : usage(res, 1, 1)),
    0.1
  );
  expect((await post()).status).toBe(500);
  expect(calls[0]?.max_output_tokens).toBe(25);
  expect((await post()).ok).toBe(true);
  expect(proxy.ledger.snapshot()).toMatchObject({ reservedUsd: 0.033, spentUsd: 0.002 });
});

it("lets a dozen queued requests finish after a slow reservation settles", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const shortWait = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation((ms) => timeout(ms === 10000 ? 5 : ms));
  let release!: (res: ServerResponse) => void;
  const first = new Promise<ServerResponse>((resolve) => {
    release = resolve;
  });
  const { post, proxy, calls } = await setup((_, res) =>
    calls.length === 1 ? release(res) : usage(res, 0, 0)
  );
  try {
    const reservations = vi.spyOn(proxy.ledger, "reserve");
    const requests = Array.from({ length: 13 }, () => post());
    const upstream = await first;
    await expect.poll(() => reservations.mock.calls.length).toBe(13);
    expect(calls).toHaveLength(1);
    usage(upstream, 0, 0);
    expect((await Promise.all(requests)).map((r) => r.status)).toEqual(Array(13).fill(200));
    expect(proxy.ledger.snapshot().reservedUsd).toBe(0);
  } finally {
    shortWait.mockRestore();
  }
});
