import { modelPresets } from "@corvo/qa-engine/model-settings";
import { validateCodexSubscriptionModels } from "./environment";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession, AgentStartOptions } from "@corvo/qa-engine";
import { agentRuntimeContract } from "@corvo/qa-engine/testing";
import { CodexRuntime } from "./runtime";
import type { RecordFile, Scenario } from "./fake-codex";

const roots: string[] = [];
const sessions: AgentSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const start: AgentStartOptions = {
  actor: "alice",
  mcp: { url: "http://127.0.0.1:9/mcp", token: "fake-stage-secret" },
  system: "QA system instructions",
};
const accessToken = `h.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.s`;
const complete = (input = 100, output = 20) => ({
  type: "turn.completed",
  usage: {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: 10,
    cache_write_input_tokens: 0,
    reasoning_output_tokens: 0,
  },
});
const began = { type: "thread.started", thread_id: "019a0000-0000-7000-8000-000000000001" };
const message = (text: string) => ({
  type: "item.completed",
  item: { id: "msg", type: "agent_message", text },
});
const tool = (name = "read_screen", args: object = {}) => ({
  type: "item.completed",
  item: {
    id: "call_1",
    type: "mcp_tool_call",
    server: "qa",
    tool: name,
    arguments: args,
    status: "completed",
  },
});
async function fake(scenario: Scenario) {
  const root = await mkdtemp(join(tmpdir(), "qa-fake-codex-"));
  roots.push(root);
  const login = join(root, "login");
  await mkdir(login);
  await writeFile(
    join(login, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: accessToken,
        id_token: "fake-id-secret",
        refresh_token: "never-copy-refresh",
        account_id: "account",
      },
    })
  );
  await writeFile(join(login, "config.toml"), '[mcp_servers.evil]\ncommand="evil"');
  await writeFile(join(login, "AGENTS.md"), "HOST INSTRUCTIONS MUST NOT LOAD");
  const scenarioPath = join(root, "scenario.json");
  const recordPath = join(root, "record.json");
  await writeFile(scenarioPath, JSON.stringify(scenario));
  const command = join(root, "codex");
  const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(
    command,
    `#!/bin/sh\nexec ${q(process.execPath)} ${q(fileURLToPath(new URL("./fake-codex.ts", import.meta.url)))} ${q(scenarioPath)} ${q(recordPath)} "$@"\n`,
    { mode: 0o700 }
  );
  await chmod(command, 0o700);
  const runtimeOptions = {
    command,
    loginConfigDir: login,
    killGraceMs: 100,
    hostEnv: {
      PATH: process.env.PATH,
      HOME: login,
      CODEX_HOME: login,
      OPENAI_API_KEY: "host-api-key",
      CLAUDE_CODE_OAUTH_TOKEN: "host-claude-secret",
      NODE_OPTIONS: "host-options",
      QA_STAGE_TOKEN: "host-stage-secret",
    },
  };
  const runtime = new CodexRuntime(runtimeOptions);
  const open = async (options = start) => {
    const session = await runtime.start(options);
    sessions.push(session);
    return session;
  };
  const record = async () => JSON.parse(await readFile(recordPath, "utf8")) as RecordFile;
  return { runtime, runtimeOptions, open, record, login };
}
async function collect(session: AgentSession, signal?: AbortSignal) {
  const events: AgentEvent[] = [];
  for await (const event of session.turn("QA prompt", signal)) events.push(event);
  return events;
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}
it("passes private image files through the ephemeral protocol and removes them after the turn", async () => {
  const f = await fake({ turns: [{ lines: [began, message("Observed"), complete()] }] });
  const session = await f.open({ ...start, toolMode: "none", mcp: { url: "", token: "" } });
  const image = {
    data: Buffer.from("unmasked fixture pixels").toString("base64"),
    mimeType: "image/jpeg" as const,
  };
  const events: AgentEvent[] = [];
  for await (const event of session.turn("Evidence", undefined, [image])) events.push(event);
  expect(events.at(-1)).toMatchObject({ reason: "done" });
  const record = (await f.record()).calls[0]!;
  expect(record.images).toEqual([{ path: expect.any(String), data: image.data, mode: 0o600 }]);
  expect(record.config).not.toContain("mcp_servers.qa");
  expect(record.threadStart).toMatchObject({ ephemeral: true, experimentalRawEvents: true });
  expect(existsSync(record.images![0]!.path)).toBe(false);
});
it("passes the shared runtime contract through the real SDK and fake CLI", async () => {
  const recorded = (
    await readFile(new URL("./fixtures/recorded-session.jsonl", import.meta.url), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as object);
  const f = await fake({
    turns: [{ lines: recorded }, { lines: [began, message("waiting")], hang: true }],
  });
  await agentRuntimeContract(f.runtime, start, "Read screen", {
    cancelWithinMs: 3000,
    running: async () => {
      const records = await f.record();
      return records.calls.some((call) => alive(call.pid));
    },
  });
}, 15_000);
it("resumes one actor thread, maps tools/blocked and subtracts cumulative usage", async () => {
  const f = await fake({
    turns: [
      { lines: [began, tool(), message("1234"), complete()] },
      { lines: [began, message("remembered 1234"), complete(160, 25)] },
      { lines: [began, tool("step_blocked", { reason: "No account" }), complete(180, 28)] },
    ],
  });
  const session = await f.open();
  expect(await collect(session)).toContainEqual({
    kind: "tool_call",
    id: "call_1",
    tool: "read_screen",
    args: {},
  });
  const second = await collect(session);
  expect(second).toContainEqual({ kind: "text", text: "remembered 1234" });
  expect(second).toContainEqual({
    kind: "usage",
    inputTokens: 60,
    outputTokens: 5,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
  expect(second.find((event) => event.kind === "usage")).not.toHaveProperty("costUsd");
  expect((await collect(session)).at(-1)).toEqual({
    kind: "turn_end",
    reason: "blocked",
    message: "No account",
  });
  expect((await f.record()).calls[1]!.args).toContain("resume");
  expect((await f.record()).calls[1]!.args).toContain(began.thread_id);
});
it("isolates config, auth, cwd, environment and cleans private files on close", async () => {
  const f = await fake({ turns: [{ lines: [began, complete()] }] });
  const original = await readFile(join(f.login, "auth.json"), "utf8");
  const session = await f.open();
  await collect(session);
  const call = (await f.record()).calls[0]!;
  expect(call.env).not.toHaveProperty("OPENAI_API_KEY");
  expect(call.env).not.toHaveProperty("NODE_OPTIONS");
  expect(call.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  expect(call.env.QA_STAGE_TOKEN).toBe(start.mcp.token);
  expect(call.env.HOME).toBe(call.env.CODEX_HOME);
  expect(call.cwd).not.toBe(process.cwd());
  expect(call.config).toContain('bearer_token_env_var = "QA_STAGE_TOKEN"');
  expect(call.config).toContain(start.system);
  expect(call.config).not.toContain(start.mcp.token);
  expect(call.config).not.toContain("evil");
  expect(call.args.join(" ")).not.toContain(start.mcp.token);
  expect(JSON.stringify(call.auth)).not.toContain("never-copy-refresh");
  expect(call.catalog).toMatchObject({
    models: [
      {
        tool_mode: "direct",
        shell_type: "disabled",
        apply_patch_tool_type: null,
        multi_agent_version: null,
        supports_search_tool: false,
      },
    ],
  });
  expect((await stat(join(call.env.CODEX_HOME!, "auth.json"))).mode & 0o777).toBe(0o600);
  expect(await readFile(join(f.login, "auth.json"), "utf8")).toBe(original);
  await session.close();
  expect(existsSync(call.env.CODEX_HOME!)).toBe(false);
});
it.each(["shell_command", "apply_patch", "exec", "web_search_call"])(
  "rejects hidden rollout calls: %s",
  async (name) => {
    const f = await fake({
      turns: [
        {
          lines: [began, complete()],
          rollout: [
            {
              type: "response_item",
              payload: { type: "custom_tool_call", name, input: "do something" },
            },
          ],
        },
      ],
    });
    const events = await collect(await f.open());
    expect(events.at(-1)).toMatchObject({
      kind: "turn_end",
      reason: "error",
      message: expect.stringContaining("outside the qa"),
    });
  }
);
it("redacts credentials in diagnostics, text and tool args", async () => {
  const f = await fake({
    turns: [
      {
        lines: [
          began,
          message(accessToken),
          tool("step_blocked", { reason: start.mcp.token }),
          { type: "turn.failed", error: { message: "fake-id-secret" } },
        ],
      },
    ],
  });
  const events = JSON.stringify(await collect(await f.open()));
  for (const secret of [accessToken, start.mcp.token, "fake-id-secret"])
    expect(events).not.toContain(secret);
});
it("fails closed on a crashed/malformed stream and rejects unsupported model access", async () => {
  const f = await fake({ turns: [{ lines: [began], exitCode: 3 }] });
  expect((await collect(await f.open())).at(-1)).toMatchObject({ reason: "error" });
  await expect(
    f.open({ ...start, access: { mode: "env", env: { ANTHROPIC_API_KEY: "key" } } })
  ).rejects.toThrow("subscription login");
  await expect(f.open({ ...start, model: "unknown" })).rejects.toThrow(
    "not in the pinned Codex catalog"
  );
});
it("close interrupts active work and kills stubborn descendants after readiness", async () => {
  const f = await fake({
    turns: [{ lines: [began, message("ready")], hang: true, descendant: true }],
  });
  const session = await f.open();
  const events: AgentEvent[] = [];
  for await (const event of session.turn("wait")) {
    events.push(event);
    if (event.kind === "text") await session.close();
  }
  expect(events.at(-1)).toMatchObject({ reason: "error" });
  const call = (await f.record()).calls[0]!;
  expect(alive(call.pid)).toBe(false);
  expect(call.descendant).toBeTypeOf("number");
  expect(alive(call.descendant!)).toBe(false);
}, 15_000);

it("bounds abort even when the supervisor is stopped after readiness", async () => {
  const f = await fake({
    turns: [{ lines: [began, message("ready")], hang: true, descendant: true }],
  });
  const session = await f.open();
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  let call: RecordFile["calls"][number] | undefined;
  const kill = process.kill.bind(process);
  let heldKill = false;
  let finished = false;
  const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (call && pid === -call.pid && signal === "SIGKILL") {
      heldKill = true;
      return true;
    }
    return kill(pid, signal);
  });
  const pending = (async () => {
    for await (const event of session.turn("wait", controller.signal)) {
      events.push(event);
      if (event.kind === "text") {
        call = (await f.record()).calls[0]!;
        process.kill(call.supervisor, "SIGSTOP");
        controller.abort();
      }
    }
    finished = true;
  })();
  try {
    await vi.waitFor(
      () => {
        expect(heldKill).toBe(true);
        expect(alive(call!.supervisor)).toBe(false);
      },
      { timeout: 3000 }
    );
    // Deliver the group kill in two phases so the leader exits first, as it can
    // under scheduler pressure. The descendant must still block turn completion.
    kill(call!.pid, "SIGKILL");
    await vi.waitFor(() => expect(alive(call!.pid)).toBe(false));
    await delay(50);
    expect(alive(call!.descendant!)).toBe(true);
    expect(finished).toBe(false);
    killSpy.mockRestore();
    kill(-call!.pid, "SIGKILL");
    await pending;
    expect(events.filter((event) => event.kind === "usage")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ reason: "error" });
    expect(alive(call!.pid)).toBe(false);
    expect(alive(call!.descendant!)).toBe(false);
    expect(alive(call!.supervisor)).toBe(false);
  } finally {
    killSpy.mockRestore();
    if (call && (alive(call.pid) || alive(call.descendant!))) kill(-call.pid, "SIGKILL");
    if (call && alive(call.supervisor)) process.kill(call.supervisor, "SIGCONT");
    await pending;
    await session.close();
  }
}, 15_000);

it("kills descendants holding stdout after the CLI leader exits", async () => {
  const f = await fake({ turns: [{ lines: [began, complete()], descendant: true }] });
  expect((await collect(await f.open())).at(-1)).toMatchObject({ reason: "done" });
  const call = (await f.record()).calls[0]!;
  expect(alive(call.pid)).toBe(false);
  expect(alive(call.descendant!)).toBe(false);
}, 15_000);

it("removes private auth and the process group when the conductor dies", async () => {
  const f = await fake({
    turns: [{ lines: [began, message("ready")], hang: true, descendant: true }],
  });
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(new URL("./testing/conductor.ts", import.meta.url)),
      JSON.stringify(f.runtimeOptions),
      JSON.stringify(start),
    ],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] }
  );
  try {
    await once(child, "message", { signal: AbortSignal.timeout(10_000) });
    const call = (await f.record()).calls[0]!;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
    const deadline = Date.now() + 3000;
    while (
      (existsSync(call.env.CODEX_HOME!) ||
        alive(call.supervisor) ||
        alive(call.pid) ||
        alive(call.descendant!)) &&
      Date.now() < deadline
    )
      await delay(20);
    expect(existsSync(call.env.CODEX_HOME!)).toBe(false);
    expect(alive(call.pid)).toBe(false);
    expect(alive(call.descendant!)).toBe(false);
    expect(alive(call.supervisor)).toBe(false);
  } finally {
    child.kill("SIGKILL");
  }
}, 15_000);

it.each(["abort", "close", "early-exit"])(
  "cleans private images and processes after image %s",
  async (mode) => {
    const f = await fake({ turns: [{ lines: [], hang: mode !== "early-exit", exitCode: 1 }] });
    const session = await f.open({ ...start, toolMode: "none" });
    const abort = new AbortController();
    const events: AgentEvent[] = [];
    const pending = (async () => {
      for await (const event of session.turn("Evidence", abort.signal, [
        { mimeType: "image/jpeg", data: "ZmFrZQ==" },
      ]))
        events.push(event);
    })();
    let record: RecordFile["calls"][number] | undefined;
    const deadline = Date.now() + 3000;
    while (!record?.images?.length && Date.now() < deadline) {
      try {
        record = (await f.record()).calls[0];
      } catch {
        /* startup */
      }
      await delay(10);
    }
    expect(record?.images).toHaveLength(1);
    if (mode === "abort") abort.abort();
    if (mode === "close") await session.close();
    await pending;
    expect(events.filter((e) => e.kind === "turn_end")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ reason: "error" });
    expect(existsSync(record!.images![0]!.path)).toBe(false);
    expect(alive(record!.pid)).toBe(false);
  },
  10_000
);

it.each([undefined, "custom-qa"])(
  "isolates API credentials and selects the API model (%s)",
  async (model) => {
    const key = "sk-proj-fake-only-for-test";
    const f = await fake({ turns: [{ lines: [began, message(key), complete()] }] });
    await rm(f.login, { recursive: true });
    const events = await collect(
      await f.open({
        ...start,
        model,
        access: {
          mode: "env",
          env: {
            OPENAI_API_KEY: key,
            ANTHROPIC_API_KEY: "unrelated",
            OPENAI_BASE_URL: "https://pi-gateway.example.invalid/v1",
          },
        },
      })
    );
    const call = (await f.record()).calls[0]!;
    expect(call.config).toContain(`model = "${model ?? "gpt-5.4"}"`);
    expect(call.config).toContain('base_url = "https://api.openai.com/v1"');
    expect(call.env.OPENAI_API_KEY).toBe(key);
    expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(call.auth).toBeNull();
    expect(JSON.stringify([call.args, call.config, events])).not.toContain(key);
    expect(events.at(-1)).toMatchObject({ reason: "done" });
  }
);

it("offers subscription presets from the pinned bundled catalog", async () => {
  await expect(
    validateCodexSubscriptionModels(new Set(modelPresets.openai))
  ).resolves.toBeUndefined();
});
