import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import type { AgentEvent, AgentStartOptions, AgentRuntime } from "@corvo/qa-engine";
import { RemoteAgentRuntime, type AgentProcess } from "./remote-runtime";
import { serveAgentWorker } from "./agent-worker";
import { agentStartSchema } from "./agent-wire";
import { stageModelAccess } from "./stage-access";

const start: AgentStartOptions = {
  actor: "alice",
  system: "Use MCP",
  mcp: { url: "http://127.0.0.1:4101/mcp", token: "actor-capability-sentinel" },
  access: {
    mode: "env",
    env: {
      ANTHROPIC_API_KEY: "model-key-sentinel",
      CLAUDE_CODE_OAUTH_TOKEN: "host-subscription-sentinel",
      OPENAI_API_KEY: "unrelated-key-sentinel",
      QA_UNUSED_TOKEN: "inventory-sentinel",
      NODE_OPTIONS: "--inspect",
    },
  },
};

it.each(["end", "close", "error"])(
  "closes a native session during an active turn on stdin %s without waiting for the turn",
  async (disconnect) => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const active = new Promise<void>((resolve) => {
      started = resolve;
    });
    const close = vi.fn(async () => {
      release();
    });
    const worker = serveAgentWorker(
      {
        id: "claude-code",
        start: async () => ({
          async *turn(): AsyncIterable<AgentEvent> {
            started();
            await blocked;
            yield { kind: "turn_end", reason: "error" };
          },
          close,
        }),
      },
      start,
      input,
      output
    );
    const settled = worker.catch(() => {});
    try {
      input.write(JSON.stringify({ instruction: "wait until closed" }) + "\n");
      await active;
      if (disconnect === "end") input.end();
      else input.destroy(disconnect === "error" ? new Error("fake disconnect") : undefined);
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 300 });
      await settled;
    } finally {
      release();
      input.destroy();
      await settled;
    }
  }
);

it.each([
  { id: "claude-code", reason: "done" as const },
  { id: "claude-code", reason: "budget" as const },
  { id: "pi", reason: "done" as const },
  { id: "claude-code", reason: "done" as const, executed: false as const },
])("streams $id/$reason worker events", async ({ id, reason, ...status }) => {
  const input = new PassThrough();
  const output = new PassThrough();
  const nativeStart = vi.fn(async () => ({
    async *turn(instruction: string): AsyncIterable<AgentEvent> {
      yield { kind: "text", text: instruction + " model-key-sentinel actor-capability-sentinel" };
      yield {
        kind: "tool_call",
        id: "call",
        tool: "view_text",
        args: { view: "web" },
        result: { ok: true, data: { text: "Hello" }, ms: 1 },
        ...status,
      };
      yield { kind: "usage", inputTokens: 3, outputTokens: 5, cacheReadTokens: 2 };
      yield { kind: "turn_end", reason };
    },
    close: vi.fn(async () => {}),
  }));
  const runtime: AgentRuntime = { id, start: nativeStart };
  let worker: Promise<void> | undefined;
  const launch = vi.fn(async (config: AgentStartOptions) => {
    worker = serveAgentWorker(runtime, config, input, output).finally(() => output.end());
    const process: AgentProcess = {
      output: (async function* () {
        for await (const data of output) yield String(data);
      })(),
      send: async (message) => {
        input.write(message);
      },
      close: async () => {
        input.end();
        await worker;
      },
    };
    return process;
  });
  const selectedStart =
    id === "pi"
      ? {
          ...start,
          access: {
            mode: "env" as const,
            env: {
              QA_UNUSED_TOKEN: "inventory-sentinel",
              OPENAI_API_KEY: "model-key-sentinel",
              ANTHROPIC_API_KEY: "unrelated-key-sentinel",
            },
          },
        }
      : { ...start, maxBudgetUsd: 0.75 };
  const session = await new RemoteAgentRuntime(id, launch).start(selectedStart);
  try {
    for (const instruction of ["first", "second"]) {
      const events = [];
      for await (const event of session.turn(instruction)) events.push(event);
      expect(events.map((event) => event.kind)).toEqual(["text", "tool_call", "usage", "turn_end"]);
      expect(events[0]).toMatchObject({ text: expect.stringContaining(instruction) });
      expect(events[1]).toMatchObject(status);
      expect(JSON.stringify(events)).not.toContain("model-key-sentinel");
      expect(JSON.stringify(events)).not.toContain("actor-capability-sentinel");
      expect(events[2]).toMatchObject({ cacheReadTokens: 2 });
      expect(events.at(-1)).toMatchObject({ kind: "turn_end", reason });
    }
    const config = launch.mock.calls[0][0];
    if (id === "claude-code")
      expect(nativeStart).toHaveBeenCalledWith(
        expect.objectContaining({ maxBudgetUsd: 0.75 }),
        undefined
      );
    expect(config.access).toEqual({
      mode: "env",
      env:
        id === "pi"
          ? { OPENAI_API_KEY: "model-key-sentinel" }
          : { ANTHROPIC_API_KEY: "model-key-sentinel" },
    });
    expect(JSON.stringify(config)).not.toContain("host-subscription-sentinel");
    expect(JSON.stringify(config)).not.toContain("inventory-sentinel");
    expect(JSON.stringify(config)).not.toContain("--inspect");
  } finally {
    await session.close();
    await session.close();
  }
  expect((await nativeStart.mock.results[0].value).close).toHaveBeenCalled();
});

it("never launches for subscription login or unsupported Codex credentials", async () => {
  const launch = vi.fn();
  await expect(
    new RemoteAgentRuntime("claude-code", launch).start({
      ...start,
      access: { mode: "inherit-login" },
    })
  ).rejects.toThrow("subscription login stays on the host");
  await expect(new RemoteAgentRuntime("codex", launch).start(start)).rejects.toThrow("Codex");
  expect(launch).not.toHaveBeenCalled();
  expect(() =>
    stageModelAccess("claude-code", { mode: "env", env: { OPENAI_API_KEY: "other-provider" } })
  ).toThrow("Missing model credentials");
  expect(
    stageModelAccess("claude-code", {
      mode: "env",
      env: { CLAUDE_CODE_OAUTH_TOKEN: "selected-setup-token", QA_OTHER: "unused" },
    })
  ).toEqual({ mode: "env", env: { CLAUDE_CODE_OAUTH_TOKEN: "selected-setup-token" } });
});

it.each([
  "not json\n",
  '{"kind":"usage","inputTokens":"model-key-sentinel"}\n',
  "x".repeat(1_048_577),
])(
  "closes malformed/disconnected transports without disclosing raw responses",
  async (response) => {
    const close = vi.fn(async () => {});
    const runtime = new RemoteAgentRuntime("claude-code", async () => ({
      output: (async function* () {
        yield response;
      })(),
      send: vi.fn(),
      close,
    }));
    await expect(runtime.start(start)).rejects.toThrow(/Invalid stage agent response|size limit/);
    expect(close).toHaveBeenCalledOnce();
  }
);

it("aborts an active turn and closes exactly once", async () => {
  const output = new PassThrough();
  output.write('{"kind":"ready"}\n');
  const close = vi.fn(async () => {
    output.end();
  });
  const signal = new AbortController();
  const runtime = new RemoteAgentRuntime("claude-code", async () => ({
    output: (async function* () {
      for await (const chunk of output) yield String(chunk);
    })(),
    send: async () => {
      signal.abort();
    },
    close,
  }));
  const session = await runtime.start(start);
  const events = [];
  for await (const event of session.turn("wait", signal.signal)) events.push(event);
  expect(events).toMatchObject([{ kind: "turn_end", reason: "error" }]);
  await session.close();
  expect(close).toHaveBeenCalledOnce();
});

it.each([0, -1, Number.NaN, Infinity])("rejects invalid remote budget %s", (maxBudgetUsd) => {
  expect(agentStartSchema.safeParse({ ...start, maxBudgetUsd }).success).toBe(false);
});

it("rejects subscription credentials even alongside a Pi API key", () => {
  expect(() =>
    stageModelAccess("pi", {
      mode: "env",
      env: { OPENAI_API_KEY: "fake", CLAUDE_CODE_OAUTH_TOKEN: "fake-subscription" },
    })
  ).toThrow("subscription");
});
