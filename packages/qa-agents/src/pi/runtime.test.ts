import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { AgentEvent, AgentSession, AgentStartOptions } from "@corvo/qa-engine";
import { agentRuntimeContract } from "@corvo/qa-engine/testing";
import { PiRuntime } from "./runtime";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const start: AgentStartOptions = {
  actor: "alice",
  system: "QA only",
  model: "fake-cheap",
  mcp: { url: "http://127.0.0.1:9/mcp", token: "fake-stage-secret" },
  access: {
    mode: "env",
    env: { OPENAI_API_KEY: "fake-provider-secret", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" },
  },
};
async function fixture(pathCommand = false) {
  const root = await mkdtemp(join(tmpdir(), "qa-fake-pi-"));
  roots.push(root);
  const command = join(root, "pi");
  await writeFile(
    command,
    `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dirname, "fake-pi.mjs")}' '${root}' "$@"\n`
  );
  await chmod(command, 0o700);
  const runtime = new PiRuntime({
    command: pathCommand ? "pi" : command,
    startupTimeoutMs: 3000,
    closeGraceMs: 50,
    killGraceMs: 100,
    interruptGraceMs: 100,
    hostEnv: {
      PATH: pathCommand
        ? `${relative(process.cwd(), root)}${delimiter}${process.env.PATH}`
        : process.env.PATH,
      HOST_SECRET: "never-inherited",
    },
  });
  return {
    runtime,
    record: async () => JSON.parse(await readFile(join(root, "record.json"), "utf8")),
  };
}
async function collect(session: AgentSession, text: string, signal?: AbortSignal) {
  const events: AgentEvent[] = [];
  for await (const event of session.turn(text, signal)) events.push(event);
  return events;
}
it("passes the AgentRuntime contract with fake RPC", async () => {
  const { runtime } = await fixture();
  await agentRuntimeContract(runtime, start, "read", {
    cancelInstruction: "wait",
    cancelWithinMs: 1500,
  });
});
it("isolates settings and credentials, emits tool calls, text and per-message usage", async () => {
  const { runtime, record } = await fixture();
  const session = await runtime.start(start);
  try {
    const events = await collect(session, "read");
    expect(events).toContainEqual({
      kind: "tool_call",
      id: "call-1",
      tool: "read_screen",
      args: {},
    });
    expect(events).toContainEqual({ kind: "text", text: "hello\u2028world" });
    expect(events).toContainEqual({
      kind: "usage",
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 0,
      costUnknown: true,
      model: {
        provider: "qa",
        model: null,
        seed: "unsupported",
        billingVersion: null,
        parameters: { thinking: "off" },
      },
    });
    expect(events.at(-1)).toEqual({ kind: "turn_end", reason: "done" });
    const data = await record();
    expect(data.args).toEqual(
      expect.arrayContaining([
        "--mode",
        "rpc",
        "--no-builtin-tools",
        "--no-extensions",
        "--no-mcp",
        "--no-context-files",
        "--no-session",
      ])
    );
    expect(data.args.join(" ")).not.toContain("fake-stage-secret");
    expect(data.env).not.toHaveProperty("HOST_SECRET");
    expect(data.env.HOME).not.toBe(process.env.HOME);
    expect(data.config).toEqual({ mcp: start.mcp, system: start.system, toolMode: undefined });
  } finally {
    await session.close();
  }
});
it("maps blocked, redacts secrets, and only reports observed gateway costs", async () => {
  const { runtime } = await fixture();
  const session = await runtime.start(start);
  try {
    expect((await collect(session, "blocked")).at(-1)).toEqual({
      kind: "turn_end",
      reason: "blocked",
      message: "missing button",
    });
    expect(await collect(session, "secret")).toContainEqual({
      kind: "text",
      text: "<redacted> <redacted>",
    });
    expect(await collect(session, "cost")).toContainEqual(
      expect.objectContaining({ kind: "usage", costUsd: 0.0001 })
    );
    expect(
      (await collect(session, "read"))
        .filter((e) => e.kind === "usage")
        .every((e) => !("costUsd" in e))
    ).toBe(true);
  } finally {
    await session.close();
  }
});
it("rejects unlisted tools and tool calls in tool-free sessions", async () => {
  for (const toolMode of [undefined, "none"] as const) {
    const { runtime } = await fixture();
    const session = await runtime.start({ ...start, toolMode });
    try {
      const events = await collect(session, toolMode ? "read" : "escape");
      expect(events.at(-1)).toMatchObject({ reason: "error" });
      expect(events.some((e) => e.kind === "tool_call")).toBe(false);
    } finally {
      await session.close();
    }
  }
});
it("bounds hung cancellation and closes an active producer without consuming events", async () => {
  const { runtime } = await fixture();
  const session = await runtime.start(start);
  const controller = new AbortController();
  const iterator = session.turn("hang", controller.signal)[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toMatchObject({ kind: "tool_call" });
  controller.abort();
  const events: AgentEvent[] = [];
  for (;;) {
    const item = await iterator.next();
    if (item.done) break;
    events.push(item.value);
  }
  expect(events.at(-1)).toMatchObject({ reason: "error" });
  await session.close();
  const other = await runtime.start(start);
  const waiting = other.turn("wait")[Symbol.asyncIterator]();
  await waiting.next();
  await other.close();
  await other.close();
  await waiting.return?.();
  await expect(collect(other, "read")).rejects.toThrow("closed");
});
it("refuses subscription access without reading host login", async () => {
  await expect(
    new PiRuntime().start({ ...start, access: { mode: "inherit-login" } })
  ).rejects.toThrow("API");
  await expect(
    new PiRuntime().start({
      ...start,
      access: { mode: "env", env: { CLAUDE_CODE_OAUTH_TOKEN: "fake" } },
    })
  ).rejects.toThrow("API");
});

it("removes the private environment after normal close and early consumer return", async () => {
  const { runtime, record } = await fixture();
  const session = await runtime.start(start);
  const home = (await record()).env.HOME as string;
  for await (const event of session.turn("wait")) {
    expect(event.kind).toBe("tool_call");
    break;
  }
  await session.close();
  await expect(readFile(join(home, ".pi/agent/settings.json"))).rejects.toThrow();
});
it("fails bounded startup and malformed RPC without leaking private state", async () => {
  for (const body of [
    "setInterval(() => {}, 1000)",
    'process.stdout.write("invalid\\n");setInterval(() => {}, 1000)',
  ]) {
    const root = await mkdtemp(join(tmpdir(), "qa-pi-bad-"));
    roots.push(root);
    const script = join(root, "bad.mjs");
    await writeFile(script, body);
    const command = join(root, "pi");
    await writeFile(command, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`, {
      mode: 0o700,
    });
    const runtime = new PiRuntime({
      command,
      startupTimeoutMs: 50,
      closeGraceMs: 10,
      killGraceMs: 20,
    });
    await expect(runtime.start(start)).rejects.toThrow(/startup timed out|Invalid Pi RPC/);
  }
});

it("resolves an explicit command through relative PATH entries before changing cwd", async () => {
  const { runtime } = await fixture(true);
  const session = await runtime.start(start);
  try {
    expect((await collect(session, "read")).at(-1)).toMatchObject({ reason: "done" });
  } finally {
    await session.close();
  }
});
