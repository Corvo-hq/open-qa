#!/usr/bin/env node
// L1 authoring: Playwright Test Agents' generator, run by Pi with Kimi, writes one spec per
// scenario against the original app. Generated once, not edited, then frozen.
//
//   node tools/pw-agents/generate.mjs --lanes 3 [--scenario bookstack/create_book ...]
//
// Writes tests/pw-agents/<app>/<name>.spec.ts and <name>.gen.json (time, tokens, tool calls).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, RESULTS, lane, loadConfig, login, resetApp, scenario, setVariant } from "../../harness/lib.mjs";

const MODEL = process.env.E2E_MODEL ?? "Kimi-K3.1-Pro";
const PI = join(ROOT, "../../node_modules/.pnpm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const { values } = parseArgs({
  options: { scenario: { type: "string", multiple: true }, lanes: { type: "string", default: "1" }, "lane-start": { type: "string", default: "0" } },
});
const ids = values.scenario ?? loadConfig().scenarios.map((s) => s.id);

const env = Object.fromEntries(
  readFileSync(join(ROOT, "../../.env"), "utf8")
    .split("\n")
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()])
);
const baseUrl = env.OPENAI_URL.replace(/\/$/, "");
const prompt = readFileSync(join(ROOT, "tools/pw-agents/agents/playwright-test-generator.md"), "utf8")
  .replace(/^---[\s\S]*?\n---\n/, "");

function piHome(l) {
  const dir = join(RESULTS, ".pi", `${l.app}-${l.n}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "models.json"), JSON.stringify({
    providers: { gw: {
      baseUrl, api: "openai-completions", apiKey: "$OPENAI_API_KEY", authHeader: true,
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
      models: [{ id: MODEL, input: ["text", "image"] }],
    } },
  }), { mode: 0o600 });
  writeFileSync(join(dir, "mcp.json"), JSON.stringify({
    mcpServers: { "playwright-test": {
      command: "npx",
      args: ["playwright", "run-test-mcp-server", "--headless", "-c", "tools/playwright/playwright.config.ts"],
      cwd: ROOT,
      env: { BASE_URL: l.url, STORAGE_STATE: l.auth, CTRF_DIR: join(dir, "ctrf") },
      timeout: 180,
    } },
  }));
  writeFileSync(join(dir, "generator.md"), prompt);
  return dir;
}

function task(s) {
  const body = s.requirement.steps
    .map((st, i) => `${i + 1}. ${st.action.trim()}\n   Expect: ${st.expectation.trim()}`)
    .join("\n");
  return [
    `<test-suite>${s.requirement.name}</test-suite>`,
    `<test-name>${s.requirement.name}</test-name>`,
    `<test-file>tests/pw-agents/${s.app}/${s.name}.spec.ts</test-file>`,
    `<seed-file>tests/pw-agents/seed.spec.ts</seed-file>`,
    `<body>The user is already signed in. Wrap each numbered step in test.step('<number>. <step>').\n${body}</body>`,
  ].join("\n");
}

async function generate(s, l) {
  const spec = join(ROOT, "tests/pw-agents", s.app, `${s.name}.spec.ts`);
  if (existsSync(spec)) return console.log(`skip ${s.id} (exists)`);
  mkdirSync(join(ROOT, "tests/pw-agents", s.app), { recursive: true });
  resetApp(s, l);
  setVariant(l, null);
  await login(s, l);
  const home = piHome(l);
  const started = Date.now();
  const events = [];
  const code = await new Promise((resolve) => {
    const child = spawn("node", [
      PI, "--mode", "json", "--print", "--no-session", "--no-context-files", "--no-skills",
      "--provider", "gw", "--model", MODEL, "--append-system-prompt", join(home, "generator.md"), task(s),
    ], {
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
    // The MCP server Pi starts keeps stdout open, so wait for Pi's own exit, then end its group.
    const killGroup = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
    const timer = setTimeout(killGroup, 15 * 60_000);
    child.on("exit", (c) => { clearTimeout(timer); setTimeout(() => { killGroup(); resolve(c); }, 500); });
  });
  const usage = { input: 0, cached: 0, output: 0, requests: 0 };
  for (const e of events)
    if (e.type === "message_end" && e.message?.role === "assistant" && e.message.usage) {
      usage.input += (e.message.usage.input ?? 0) + (e.message.usage.cacheRead ?? 0);
      usage.cached += e.message.usage.cacheRead ?? 0;
      usage.output += e.message.usage.output ?? 0;
      usage.requests++;
    }
  const record = {
    scenario: s.id,
    model: MODEL,
    exitCode: code,
    wallMs: Date.now() - started,
    written: existsSync(spec),
    toolCalls: events.filter((e) => e.type === "tool_execution_start").map((e) => e.toolName),
    usage,
  };
  writeFileSync(join(ROOT, "tests/pw-agents", s.app, `${s.name}.gen.json`), JSON.stringify(record, null, 2));
  console.log(`${s.id}: ${record.written ? "written" : "NO SPEC"} in ${Math.round(record.wallMs / 1000)}s, ${record.toolCalls.length} tool calls`);
}

const byApp = Object.groupBy(ids.map(scenario), (s) => s.app);
const proxies = [];
const lanes = [];
for (const [app, list] of Object.entries(byApp))
  for (let n = Number(values["lane-start"]); n < Number(values["lane-start"]) + Number(values.lanes); n++) {
    const l = lane(app, n);
    setVariant(l, null);
    proxies.push(spawn("node", ["sut/proxy.mjs", "--listen", String(l.proxyPort), "--upstream", l.upstream, "--state", l.state], { cwd: ROOT, stdio: "ignore" }));
    lanes.push([l, list]);
  }
await new Promise((r) => setTimeout(r, 1000));
try {
  await Promise.all(lanes.map(async ([l, list]) => { for (let s = list.shift(); s; s = list.shift()) await generate(s, l); }));
} finally {
  for (const p of proxies) p.kill();
}
