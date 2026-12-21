import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession, AgentStartOptions } from "@corvo/qa-engine";
import { agentRuntimeContract } from "@corvo/qa-engine/testing";
import type { FakeRecord, FakeScenario } from "./fake-claude";
import { ClaudeCodeRuntime, type ClaudeCodeRuntimeOptions } from "./runtime";
import type { ClaudeCodeSession } from "./session";

const here = path.dirname(fileURLToPath(import.meta.url));
const LOGIN_TOKEN = "sk-ant-oat01-fake-login-token";
const MCP_TOKEN = "stage-actor-token-0001";
const start: AgentStartOptions = {
  actor: "alice",
  mcp: { url: "http://127.0.0.1:9/mcp", token: MCP_TOKEN },
  system: "You are a QA tester.",
  model: "sonnet",
};

// Authored protocol turns; rebuild with apps/qa/scripts/synthetic-fixtures.mjs.
async function recordedTurns(): Promise<string[][]> {
  const lines = (await readFile(path.join(here, "fixtures", "recorded-session.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean);
  const turns: string[][] = [[]];
  for (const line of lines) {
    turns.at(-1)!.push(line);
    if (JSON.parse(line).type === "result") turns.push([]);
  }
  return turns.filter((turn) => turn.length > 0);
}
const recorded = await recordedTurns();
const [readScreen, followUp, blocked, interrupted, pong] = recorded as [
  string[],
  string[],
  string[],
  string[],
  string[],
];
const withInit = (lines: string[], init: object) => [
  JSON.stringify({ ...JSON.parse(lines[0]!), ...init }),
  ...lines.slice(1),
];

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fake(scenario: FakeScenario, options: ClaudeCodeRuntimeOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "fake-claude-test-"));
  roots.push(root);
  const scenarioPath = path.join(root, "scenario.json");
  const recordPath = path.join(root, "record.json");
  const command = path.join(root, "claude");
  const login = path.join(root, "login");
  await writeFile(scenarioPath, JSON.stringify(scenario));
  await writeFile(
    command,
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, "fake-claude.ts")}" "${scenarioPath}" "${recordPath}" "$@"\n`
  );
  await chmod(command, 0o700);
  await mkdir(login);
  await writeFile(
    path.join(login, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: LOGIN_TOKEN,
        refreshToken: "never-copied",
        expiresAt: Date.now() + 3_600_000,
      },
    })
  );
  const runtime = new ClaudeCodeRuntime({
    command,
    loginConfigDir: login,
    hostEnv: {
      PATH: process.env.PATH,
      HOME: "/home/developer",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "parent-session",
      ANTHROPIC_API_KEY: "host-api-key",
    },
    interruptGraceMs: 500,
    closeGraceMs: 500,
    killGraceMs: 500,
    ...options,
  });
  const readRecord = async () => JSON.parse(await readFile(recordPath, "utf8")) as FakeRecord;
  return {
    runtime,
    command,
    setScenario: (next: FakeScenario) => writeFile(scenarioPath, JSON.stringify(next)),
    helpCount: async () => (await readFile(`${recordPath}.help-count`, "utf8")).length,
    readRecord,
    readHelp: async () =>
      JSON.parse(await readFile(`${recordPath}.help`, "utf8")) as Pick<
        FakeRecord,
        "args" | "env" | "pid"
      >,
    hasHelp: () => existsSync(`${recordPath}.help`),
  };
}

async function collect(session: AgentSession, instruction: string, signal?: AbortSignal) {
  const events: AgentEvent[] = [];
  for await (const event of session.turn(instruction, signal)) events.push(event);
  return events;
}

// A killed process whose parent already exited stays a zombie until its new parent reaps it.
function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (pid < 0) return true;
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}
const groupAlive = (session: AgentSession) => alive(-(session as ClaudeCodeSession).pid);

describe("ClaudeCodeRuntime", () => {
  it("passes remaining metered dollars after a credential-free help probe and maps early budget termination", async () => {
    const lines = [
      ...pong.slice(0, -1),
      JSON.stringify({
        type: "result",
        subtype: "error_max_budget_usd",
        total_cost_usd: 0.6,
        usage: { input_tokens: 3, output_tokens: 2 },
      }),
    ];
    const { runtime, readRecord, readHelp } = await fake({ turns: [{ lines }] });
    const session = await runtime.start({
      ...start,
      maxBudgetUsd: 0.75,
      access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-metered-key" } },
    });
    try {
      const events = await collect(session, "Use the remaining budget");
      const record = await readRecord();
      expect(record.args[record.args.indexOf("--max-budget-usd") + 1]).toBe("0.75");
      const help = await readHelp();
      expect(help.args).toEqual(["--help"]);
      expect(JSON.stringify(help)).not.toMatch(
        /fake-metered-key|host-api-key|stage-actor-token|ANTHROPIC_API_KEY|AUTH_TOKEN|OAUTH_TOKEN/
      );
      expect(help.env.HOME).toBe(record.env.HOME);
      expect(events).toContainEqual(expect.objectContaining({ kind: "usage", costUsd: 0.6 }));
      expect(events.at(-1)).toMatchObject({ kind: "turn_end", reason: "budget" });
    } finally {
      await session.close();
    }
  });

  it("cancels a help probe before launching the actor and removes its private environment", async () => {
    const { runtime, hasHelp, readHelp } = await fake({ help: "hang", turns: [] });
    const controller = new AbortController();
    const starting = runtime.start(
      {
        ...start,
        maxBudgetUsd: 0.75,
        access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-metered-key" } },
      },
      controller.signal
    );
    const rejected = expect(starting).rejects.toThrow("Stop probe");
    try {
      await vi.waitFor(() => expect(hasHelp()).toBe(true));
      const help = await readHelp();
      controller.abort(new Error("Stop probe"));
      await rejected;
      expect(alive(help.pid)).toBe(false);
      expect(existsSync(help.env.HOME!)).toBe(false);
    } finally {
      controller.abort(new Error("Stop probe"));
      await rejected;
    }
  });

  it.each(["subscription", "oauth", "no-limit"] as const)(
    "omits both probe and cap for %s",
    async (mode) => {
      const { runtime, readRecord, hasHelp } = await fake({ turns: [{ lines: pong }] });
      const session = await runtime.start({
        ...start,
        ...(mode !== "no-limit" && { maxBudgetUsd: 0.75 }),
        ...(mode !== "subscription" && {
          access: {
            mode: "env" as const,
            env:
              mode === "oauth"
                ? { CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth" }
                : { ANTHROPIC_API_KEY: "fake-metered-key" },
          },
        }),
      });
      try {
        expect((await collect(session, "Continue")).at(-1)).toMatchObject({ reason: "done" });
        expect((await readRecord()).args).not.toContain("--max-budget-usd");
        expect(hasHelp()).toBe(false);
      } finally {
        await session.close();
      }
    }
  );

  it.each(["unsupported", "error", "hang"] as const)(
    "falls back without a cap when help is %s",
    async (help) => {
      const warning = vi.spyOn(console, "warn");
      const { runtime, readRecord, readHelp } = await fake({ help, turns: [{ lines: pong }] });
      const session = await runtime.start({
        ...start,
        maxBudgetUsd: 0.75,
        access: { mode: "env", env: { ANTHROPIC_AUTH_TOKEN: "fake-metered-token" } },
      });
      try {
        expect((await collect(session, "Continue")).at(-1)).toMatchObject({ reason: "done" });
        expect((await readRecord()).args).not.toContain("--max-budget-usd");
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining("could not apply --max-budget-usd")
        );
        expect(alive((await readHelp()).pid)).toBe(false);
      } finally {
        warning.mockRestore();
        await session.close();
      }
    }
  );

  it.each(["supported", "unsupported"] as const)(
    "caches successful %s help by entry path across runtime instances",
    async (help) => {
      const f = await fake({ help, turns: [{ lines: pong }] });
      const alias = `${f.command}-alias`;
      await symlink(f.command, alias);
      const runtimes = [
        f.runtime,
        new ClaudeCodeRuntime({ command: alias }),
        new ClaudeCodeRuntime({ command: alias }),
        new ClaudeCodeRuntime({
          command: "claude",
          hostEnv: { PATH: `${path.dirname(f.command)}:${process.env.PATH}` },
        }),
      ];
      for (const runtime of runtimes) {
        const session = await runtime.start({
          ...start,
          maxBudgetUsd: 0.75,
          access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-metered-key" } },
        });
        try {
          expect((await collect(session, "Continue")).at(-1)).toMatchObject({ reason: "done" });
          expect((await f.readRecord()).args.includes("--max-budget-usd")).toBe(
            help === "supported"
          );
        } finally {
          await session.close();
        }
      }
      expect(await f.helpCount()).toBe(2);
    }
  );

  it.each([false, true])(
    "keeps multicall alias help and session entry consistent (alias support: %s)",
    async (aliasSupported) => {
      const aliasFake = await fake({
        help: aliasSupported ? "supported" : "unsupported",
        turns: [{ lines: pong }],
      });
      const targetFake = await fake({
        help: aliasSupported ? "unsupported" : "supported",
        turns: [{ lines: pong }],
      });
      const root = path.dirname(aliasFake.command);
      const target = path.join(root, "multicall");
      const alias = path.join(root, "claude-alias");
      const entries = path.join(root, "entries");
      await writeFile(
        target,
        `#!/bin/sh
printf '%s\n' "$0" >> "${entries}"
case "$0" in
  */claude-alias) command="${aliasFake.command}"; supported=${aliasSupported ? 1 : 0};;
  *) command="${targetFake.command}"; supported=${aliasSupported ? 0 : 1};;
esac
if [ "$supported" = 0 ]; then
  for arg in "$@"; do
    if [ "$arg" = "--max-budget-usd" ]; then exit 1; fi
  done
fi
exec "$command" "$@"
`,
        { mode: 0o700 }
      );
      await symlink(target, alias);
      for (const command of ["claude-alias", target, alias, target]) {
        const isAlias = command !== target;
        const runtime = new ClaudeCodeRuntime({ command, hostEnv: { PATH: root } });
        const session = await runtime.start({
          ...start,
          maxBudgetUsd: 0.75,
          access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-metered-key" } },
        });
        try {
          expect((await collect(session, "Continue")).at(-1)).toMatchObject({ reason: "done" });
          const record = await (isAlias ? aliasFake : targetFake).readRecord();
          expect(record.args.includes("--max-budget-usd")).toBe(
            isAlias ? aliasSupported : !aliasSupported
          );
        } finally {
          await session.close();
        }
      }
      expect(await aliasFake.helpCount()).toBe(1);
      expect(await targetFake.helpCount()).toBe(1);
      expect((await readFile(entries, "utf8")).trim().split("\n")).toEqual([
        alias,
        alias,
        target,
        target,
        alias,
        target,
      ]);
    }
  );

  it("skips PATH shadow directories and caches each actual binary independently", async () => {
    const shadow = await mkdtemp(path.join(tmpdir(), "claude-shadow-"));
    roots.push(shadow);
    await mkdir(path.join(shadow, "claude"));
    const modern = await fake({ help: "supported", turns: [{ lines: pong }] });
    const old = await fake({ help: "unsupported", turns: [{ lines: pong }] });
    for (const binary of [modern, old, modern, old]) {
      const runtime = new ClaudeCodeRuntime({
        command: "claude",
        hostEnv: { PATH: `${shadow}:${path.dirname(binary.command)}` },
      });
      const session = await runtime.start({
        ...start,
        maxBudgetUsd: 0.75,
        access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-metered-key" } },
      });
      try {
        expect((await collect(session, "Continue")).at(-1)).toMatchObject({ reason: "done" });
        expect((await binary.readRecord()).args.includes("--max-budget-usd")).toBe(
          binary === modern
        );
      } finally {
        await session.close();
      }
    }
    expect(await modern.helpCount()).toBe(1);
    expect(await old.helpCount()).toBe(1);
  });

  it.each(["error", "hang"] as const)(
    "does not cache a %s probe as supported and retries the next session",
    async (help) => {
      const f = await fake({ help, turns: [{ lines: pong }] });
      for (const supported of [false, true]) {
        const session = await f.runtime.start({
          ...start,
          maxBudgetUsd: 0.75,
          access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-metered-key" } },
        });
        try {
          expect((await collect(session, "Continue")).at(-1)).toMatchObject({ reason: "done" });
          expect((await f.readRecord()).args.includes("--max-budget-usd")).toBe(supported);
        } finally {
          await session.close();
        }
        await f.setScenario({ help: "supported", turns: [{ lines: pong }] });
      }
      expect(await f.helpCount()).toBe(2);
    }
  );

  it("omits a sub-microdollar cap without stopping the actor or passing zero", async () => {
    const f = await fake({ turns: [{ lines: pong }] });
    const session = await f.runtime.start({
      ...start,
      maxBudgetUsd: 1e-7,
      access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-metered-key" } },
    });
    try {
      expect((await collect(session, "Continue")).at(-1)).toMatchObject({ reason: "done" });
      expect((await f.readRecord()).args).not.toContain("--max-budget-usd");
    } finally {
      await session.close();
    }
  });

  it("sends independent image content blocks through stream-json", async () => {
    const lines = withInit(pong, { tools: [], mcp_servers: [] });
    const { runtime, readRecord } = await fake({ turns: [{ lines }] });
    const session = await runtime.start({
      ...start,
      toolMode: "none",
      mcp: { url: "", token: "" },
    });
    const image = {
      data: Buffer.from("unmasked fixture pixels").toString("base64"),
      mimeType: "image/jpeg" as const,
    };
    try {
      const events: AgentEvent[] = [];
      for await (const event of session.turn("Evidence", undefined, [image])) events.push(event);
      expect(events.at(-1)).toMatchObject({ reason: "done" });
      expect((await readRecord()).stdin).toContainEqual({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "text", text: "Evidence" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: image.data },
            },
          ],
        },
      });
    } finally {
      await session.close();
    }
  });
  it("starts an independent session with no tools, servers, or stage credentials", async () => {
    const lines = withInit(pong, { tools: [], mcp_servers: [] });
    const { runtime, readRecord } = await fake({ turns: [{ lines }] });
    const session = await runtime.start({
      ...start,
      toolMode: "none",
      mcp: { url: "", token: "" },
    });
    try {
      expect((await collect(session, "Judge evidence")).at(-1)).toMatchObject({ reason: "done" });
      const record = await readRecord();
      expect(record.mcpConfig).toEqual({ mcpServers: {} });
      const allowed = record.args.indexOf("--allowedTools");
      expect(record.args[allowed + 1]).toBe("");
      expect(JSON.stringify(record)).not.toContain(MCP_TOKEN);
    } finally {
      await session.close();
    }
  });
  it("rejects a tool-bearing init in an independent session", async () => {
    const { runtime } = await fake({ turns: [{ lines: readScreen }] });
    const session = await runtime.start({
      ...start,
      toolMode: "none",
      mcp: { url: "", token: "" },
    });
    try {
      expect((await collect(session, "Judge")).at(-1)).toMatchObject({
        reason: "error",
        message: expect.stringContaining("Tool-free"),
      });
    } finally {
      await session.close();
    }
  });
  it("passes the AgentRuntime contract", async () => {
    const { runtime } = await fake({ turns: [{ lines: readScreen }, { lines: interrupted }] });
    await agentRuntimeContract(runtime, start, "Call read_screen.", {
      cancelInstruction: "Call the wait tool.",
      cancelWithinMs: 2000,
      running: groupAlive,
    });
  });

  it("normalizes recorded turns into text, tool calls, per-turn usage and done", async () => {
    const { runtime } = await fake({ turns: [{ lines: readScreen }, { lines: followUp }] });
    const session = await runtime.start({
      ...start,
      access: { mode: "env", env: { ANTHROPIC_API_KEY: "fake-api-key" } },
    });
    try {
      const first = await collect(session, "Call read_screen and reply with only the number.");
      expect(first).toEqual([
        { kind: "tool_call", id: expect.any(String), tool: "read_screen", args: {} },
        { kind: "text", text: "5226" },
        {
          kind: "usage",
          inputTokens: 4,
          outputTokens: 38,
          cacheReadTokens: 4191,
          cacheWriteTokens: 2123,
          costUsd: 0.0092991,
        },
        { kind: "turn_end", reason: "done" },
      ]);
      const second = await collect(session, "What was that number plus 1?");
      expect(second.find((event) => event.kind === "text")).toEqual({ kind: "text", text: "5227" });
      const usage = second.find((event) => event.kind === "usage");
      // total_cost_usd is cumulative for the process; a turn costs the difference.
      expect(usage?.kind === "usage" && usage.costUsd).toBeCloseTo(0.0098545 - 0.0092991, 9);
      expect(second.at(-1)).toEqual({ kind: "turn_end", reason: "done" });
    } finally {
      await session.close();
    }
  });

  it("ends a turn as blocked when the agent calls step_blocked", async () => {
    const { runtime } = await fake({ turns: [{ lines: blocked }] });
    const session = await runtime.start(start);
    try {
      const events = await collect(session, "Call step_blocked.");
      expect(events).toContainEqual(
        expect.objectContaining({ kind: "tool_call", tool: "step_blocked" })
      );
      expect(events.at(-1)).toEqual({
        kind: "turn_end",
        reason: "blocked",
        message: "login page missing",
      });
    } finally {
      await session.close();
    }
  });

  it("interrupts an aborted turn and keeps the session for the next one", async () => {
    const { runtime, readRecord } = await fake({
      turns: [{ lines: interrupted }, { lines: pong }],
    });
    const session = await runtime.start(start);
    try {
      const controller = new AbortController();
      const pending = collect(session, "Call the wait tool.", controller.signal);
      await vi.waitFor(
        async () =>
          expect((await readRecord()).stdin).toContainEqual(
            expect.objectContaining({ type: "user" })
          ),
        { timeout: 3000 }
      );
      controller.abort();
      const events = await pending;
      expect(events.at(-2)).toMatchObject({ kind: "usage", outputTokens: 55 });
      expect(events.at(-1)).toEqual({
        kind: "turn_end",
        reason: "error",
        message: "Turn canceled",
      });
      expect((await readRecord()).stdin).toContainEqual(
        expect.objectContaining({ type: "control_request", request: { subtype: "interrupt" } })
      );
      const next = await collect(session, "Reply with only the word PONG.");
      expect(next.at(-1)).toEqual({ kind: "turn_end", reason: "done" });
      expect(next).toContainEqual({ kind: "text", text: "PONG" });
    } finally {
      await session.close();
    }
  });

  it("kills the process when an interrupt goes unanswered", async () => {
    const { runtime, readRecord } = await fake({
      turns: [{ lines: interrupted }],
      ignoreInterrupt: true,
    });
    const session = await runtime.start(start);
    try {
      const controller = new AbortController();
      const pending = collect(session, "Call the wait tool.", controller.signal);
      await vi.waitFor(
        async () =>
          expect((await readRecord()).stdin).toContainEqual(
            expect.objectContaining({ type: "user" })
          ),
        { timeout: 3000 }
      );
      controller.abort();
      const events = await pending;
      expect(events.at(-1)).toEqual({
        kind: "turn_end",
        reason: "error",
        message: "Turn canceled",
      });
      expect(groupAlive(session)).toBe(false);
      const after = await collect(session, "Anything.");
      expect(after.at(-1)).toMatchObject({ kind: "turn_end", reason: "error" });
    } finally {
      await session.close();
    }
  });

  it("starts claude in a clean room: MCP tools only, no personal settings, an empty directory", async () => {
    const { runtime, readRecord } = await fake({ turns: [{ lines: readScreen }] });
    const session = await runtime.start(start);
    await collect(session, "Call read_screen.");
    const record = await readRecord();
    await session.close();

    const flag = (name: string) => record.args[record.args.indexOf(name) + 1];
    expect(record.args.slice(0, 6)).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
    ]);
    expect(flag("--tools")).toBe("");
    expect(flag("--allowedTools")).toBe("mcp__qa__*");
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(flag("--setting-sources")).toBe("");
    expect(flag("--model")).toBe("sonnet");
    expect(flag("--append-system-prompt")).toBe("You are a QA tester.");
    expect(record.args).toEqual(
      expect.arrayContaining([
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--no-session-persistence",
      ])
    );
    expect(record.args.join(" ")).not.toContain(MCP_TOKEN);
    expect(record.mcpConfig).toEqual({
      mcpServers: {
        qa: { type: "http", url: start.mcp.url, headers: { Authorization: `Bearer ${MCP_TOKEN}` } },
      },
    });

    expect(record.cwdEntries).toEqual([]);
    expect(record.cwd.startsWith(path.join(tmpdir(), "open-qa-claude-"))).toBe(true);
    expect(path.dirname(record.env.CLAUDE_CONFIG_DIR!)).toBe(record.env.HOME);
    expect(record.env.HOME).not.toBe("/home/developer");
    expect(record.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(LOGIN_TOKEN);
    expect(record.env).not.toHaveProperty("CLAUDECODE");
    expect(record.env).not.toHaveProperty("CLAUDE_CODE_SESSION_ID");
    expect(record.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(JSON.stringify(record)).not.toContain("never-copied");
    expect(existsSync(record.env.HOME!)).toBe(false);
  });

  it("passes env model access through instead of reading the login", async () => {
    const { runtime, readRecord } = await fake(
      { turns: [{ lines: readScreen }] },
      { loginConfigDir: "/nonexistent" }
    );
    const session = await runtime.start({
      ...start,
      access: {
        mode: "env",
        env: {
          ANTHROPIC_BASE_URL: "https://litellm.example",
          ANTHROPIC_AUTH_TOKEN: "team-key",
          OPENAI_API_KEY: "unrelated",
        },
      },
    });
    await collect(session, "Call read_screen.");
    await session.close();
    const { env, args } = await readRecord();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(JSON.stringify(args)).not.toContain("team-key");
    expect(env.ANTHROPIC_BASE_URL).toBe("https://litellm.example");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("team-key");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    await expect(
      runtime.start({ ...start, access: { mode: "env", env: { HOME: "/home/developer" } } })
    ).rejects.toThrow("may not set HOME");
  });

  it("refuses a session whose CLI exposes tools outside the qa server", async () => {
    const { runtime } = await fake({
      turns: [{ lines: withInit(readScreen, { tools: ["Bash", "Read", "mcp__qa__read_screen"] }) }],
    });
    const session = await runtime.start(start);
    try {
      const events = await collect(session, "Call read_screen.");
      expect(events.some((event) => event.kind === "tool_call")).toBe(false);
      expect(events.at(-1)).toEqual({
        kind: "turn_end",
        reason: "error",
        message: "Claude Code exposed tools outside the qa MCP server: Bash, Read",
      });
      expect(groupAlive(session)).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("reports a crash with redacted stderr and keeps failing turns without throwing", async () => {
    const { runtime } = await fake({
      turns: [{ lines: [], exit: { code: 1, stderr: `auth failed for ${LOGIN_TOKEN}` } }],
    });
    const session = await runtime.start(start);
    try {
      const events = await collect(session, "Call read_screen.");
      expect(events).toEqual([
        { kind: "usage", inputTokens: 0, outputTokens: 0 },
        {
          kind: "turn_end",
          reason: "error",
          message: "Claude Code exited (code 1): auth failed for <redacted>",
        },
      ]);
      expect((await collect(session, "Again.")).at(-1)).toMatchObject({ reason: "error" });
    } finally {
      await session.close();
    }
  });

  it("close ends the whole process tree, even a process that ignores SIGTERM", async () => {
    const { runtime, readRecord } = await fake({
      turns: [{ lines: readScreen }],
      stubborn: true,
      grandchild: true,
    });
    const session = await runtime.start(start);
    await collect(session, "Call read_screen.");
    const { pid, grandchildPid } = await readRecord();
    expect(alive(pid) && alive(grandchildPid)).toBe(true);
    await session.close();
    await session.close();
    expect(alive(pid)).toBe(false);
    expect(alive(grandchildPid)).toBe(false);
    await expect(collect(session, "Again.")).rejects.toThrow("closed");
  });

  it("close ends a descendant that keeps stdout open after Claude Code exits", async () => {
    const { runtime, readRecord } = await fake({
      turns: [{ lines: readScreen }],
      grandchild: "holds-stdout",
    });
    const session = await runtime.start(start);
    await collect(session, "Call read_screen.");
    const { grandchildPid, env } = await readRecord();
    expect(alive(grandchildPid)).toBe(true);
    const started = Date.now();
    await session.close();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(alive(grandchildPid)).toBe(false);
    expect(existsSync(env.HOME!)).toBe(false);
  });

  it("ends a crashed turn even when a descendant keeps stdout open", async () => {
    const { runtime, readRecord } = await fake({
      turns: [{ lines: readScreen }, { lines: [], exit: { code: 2, stderr: "crashed" } }],
      grandchild: "holds-stdout",
    });
    const session = await runtime.start(start);
    try {
      await collect(session, "Call read_screen.");
      const events = await collect(session, "Again.");
      expect(events.at(-1)).toEqual({
        kind: "turn_end",
        reason: "error",
        message: "Claude Code exited (code 2): crashed",
      });
      expect(alive((await readRecord()).grandchildPid)).toBe(false);
    } finally {
      await session.close();
    }
  });

  it("masks known secrets in error results and text from stdout", async () => {
    const result = JSON.parse(readScreen.at(-1)!);
    const leaky = [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: `token ${MCP_TOKEN}` }] },
      }),
      JSON.stringify({
        ...result,
        subtype: "error_during_execution",
        is_error: true,
        errors: [`MCP auth failed with Bearer ${MCP_TOKEN}`, `login ${LOGIN_TOKEN} rejected`],
      }),
    ];
    const { runtime } = await fake({ turns: [{ lines: [readScreen[0]!, ...leaky] }] });
    const session = await runtime.start(start);
    try {
      const events = await collect(session, "Call read_screen.");
      expect(JSON.stringify(events)).not.toContain(MCP_TOKEN);
      expect(JSON.stringify(events)).not.toContain(LOGIN_TOKEN);
      expect(events).toContainEqual({ kind: "text", text: "token <redacted>" });
      expect(events.at(-1)).toEqual({
        kind: "turn_end",
        reason: "error",
        message: "MCP auth failed with Bearer <redacted>; login <redacted> rejected",
      });
    } finally {
      await session.close();
    }
  });

  it("rejects start when the claude command is missing", async () => {
    const runtime = new ClaudeCodeRuntime({
      command: "/nonexistent/claude",
      hostEnv: {},
      loginConfigDir: "/nonexistent",
    });
    await expect(
      runtime.start({ ...start, access: { mode: "env", env: { CLAUDE_CODE_OAUTH_TOKEN: "t" } } })
    ).rejects.toThrow("Could not start Claude Code (/nonexistent/claude)");
  });
});
