// Run Pi (the agent runtime L1 and open-qa use) with Kimi through the gateway, for authoring
// steps: L0 by Kimi (tools/playwright-kimi/author.mjs) and L1 healing (tools/pw-agents/heal.mjs).
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, RESULTS } from "../harness/lib.mjs";

export const MODEL = process.env.E2E_MODEL ?? "Kimi-K3.1-Pro";
const PI = join(ROOT, "../../node_modules/.pnpm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

const env = Object.fromEntries(
  readFileSync(join(ROOT, "../../.env"), "utf8")
    .split("\n")
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()])
);

/** A fresh Pi home with the gateway model and, when `mcpLane` is given, the playwright-test MCP server on that lane. */
export function piHome(name, mcpLane) {
  const dir = join(RESULTS, ".pi", name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "models.json"), JSON.stringify({
    providers: { gw: {
      baseUrl: env.OPENAI_URL.replace(/\/$/, ""), api: "openai-completions", apiKey: "$OPENAI_API_KEY", authHeader: true,
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
      models: [{ id: MODEL, input: ["text", "image"] }],
    } },
  }), { mode: 0o600 });
  if (mcpLane)
    writeFileSync(join(dir, "mcp.json"), JSON.stringify({
      mcpServers: { "playwright-test": {
        command: "npx",
        args: ["playwright", "run-test-mcp-server", "--headless", "-c", "tools/playwright/playwright.config.ts"],
        cwd: ROOT,
        env: { BASE_URL: mcpLane.url, STORAGE_STATE: mcpLane.auth, CTRF_DIR: join(dir, "ctrf") },
        timeout: 180,
      } },
    }));
  return dir;
}

/** Run one Pi task to completion; returns exit code, time, tool calls, token usage and the final reply. */
export async function runPi(home, task, { systemPromptFile, timeoutMs = 15 * 60_000 } = {}) {
  const args = [PI, "--mode", "json", "--print", "--no-session", "--no-context-files", "--no-skills", "--provider", "gw", "--model", MODEL];
  if (systemPromptFile) args.push("--append-system-prompt", systemPromptFile);
  args.push(task);
  const started = Date.now();
  const events = [];
  const code = await new Promise((resolve) => {
    const child = spawn("node", args, {
      cwd: ROOT,
      env: { ...process.env, PI_CODING_AGENT_DIR: home, OPENAI_API_KEY: env.OPENAI_API_KEY },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try { events.push(JSON.parse(line)); } catch {}
      }
    });
    // An MCP server Pi starts keeps stdout open, so wait for Pi's own exit, then end its group.
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
    const timer = setTimeout(killGroup, timeoutMs);
    child.on("exit", (c) => { clearTimeout(timer); setTimeout(() => { killGroup(); resolve(c); }, 500); });
  });
  const usage = { input: 0, cached: 0, output: 0, requests: 0 };
  let reply = "";
  for (const e of events)
    if (e.type === "message_end" && e.message?.role === "assistant") {
      const u = e.message.usage;
      if (u) {
        usage.input += (u.input ?? 0) + (u.cacheRead ?? 0);
        usage.cached += u.cacheRead ?? 0;
        usage.output += u.output ?? 0;
        usage.requests++;
      }
      const text = (e.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (text) reply = text;
    }
  return {
    model: MODEL,
    exitCode: code,
    wallMs: Date.now() - started,
    toolCalls: events.filter((e) => e.type === "tool_execution_start").map((e) => e.toolName),
    usage,
    reply,
  };
}
