#!/usr/bin/env node
// Run tool × scenario × version × repetition, one at a time (shared SUT, no parallelism).
//
//   node harness/run.mjs --tool playwright --scenario bookstack/create_book --variant all --reps 3
//
// Needs the SUT stack and the proxy (sut/proxy.mjs) running, and OPENAI_URL/OPENAI_API_KEY in
// ../../.env for the AI tools. Each run writes results/runs/<tool>/<app>/<name>/<variant>/<rep>/.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  BENCHMARK,
  RESULTS,
  ROOT,
  VARIANTS,
  buildVariant,
  loadConfig,
  login,
  resetApp,
  scenario,
  setVariant,
} from "./lib.mjs";

export const MODEL = process.env.E2E_MODEL ?? "Kimi-K3.1-Pro";
const TOOLS = ["playwright", "pw-agents", "midscene", "browser-use"];

function loadEnv() {
  const file = join(ROOT, "../../.env");
  if (!existsSync(file)) return {};
  const env = Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()])
  );
  return { OPENAI_API_KEY: env.OPENAI_API_KEY, OPENAI_BASE_URL: env.OPENAI_URL?.replace(/\/$/, "") };
}

function exec(command, args, env, logFile) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, ...env } });
    const log = [];
    child.stdout.on("data", (d) => log.push(d));
    child.stderr.on("data", (d) => log.push(d));
    child.on("close", (code) => {
      writeFileSync(logFile, Buffer.concat(log));
      resolve(code);
    });
  });
}

async function withCdpBrowser(storageState, fn) {
  const { chromium } = await import("@playwright/test");
  const port = 9300 + Math.floor(Math.random() * 500);
  const dir = join(RESULTS, ".profiles", String(port));
  const context = await chromium.launchPersistentContext(dir, {
    headless: true,
    args: [`--remote-debugging-port=${port}`],
  });
  try {
    const state = JSON.parse(readFileSync(storageState, "utf8"));
    await context.addCookies(state.cookies);
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await context.close();
  }
}

async function runTool(tool, s, out, auth, env) {
  const log = join(out, "tool.log");
  const common = { STORAGE_STATE: auth, CTRF_DIR: out, BASE_URL: s.appConfig.url };
  const requirement = join(BENCHMARK, s.app, "test_cases", `${s.name}.yaml`);
  switch (tool) {
    case "playwright":
    case "pw-agents": {
      const spec = join(ROOT, "tests", tool, s.app, `${s.name}.spec.ts`);
      if (!existsSync(spec)) throw new Error(`No frozen ${tool} spec: ${spec}`);
      return exec("npx", ["playwright", "test", "-c", "tools/playwright/playwright.config.ts", spec], common, log);
    }
    case "midscene":
      return exec("npx", ["playwright", "test", "-c", "tools/midscene/playwright.config.ts"], {
        ...common,
        REQUIREMENT_FILE: requirement,
        MIDSCENE_RUN_DIR: join(out, "midscene"),
        MIDSCENE_MODEL_BASE_URL: env.OPENAI_BASE_URL,
        MIDSCENE_MODEL_API_KEY: env.OPENAI_API_KEY,
        MIDSCENE_MODEL_NAME: MODEL,
        MIDSCENE_MODEL_FAMILY: "kimi3",
      }, log);
    case "browser-use":
      return withCdpBrowser(auth, (cdp) =>
        exec(join(ROOT, ".venv/bin/python"), [
          "tools/browser-use/run.py",
          "--requirement", requirement,
          "--cdp-url", cdp,
          "--base-url", s.appConfig.url,
          "--out", out,
          "--model", MODEL,
        ], env, log)
      );
    default:
      throw new Error(`Unknown tool ${tool}`);
  }
}

function verdict(out) {
  const file = join(out, "ctrf.json");
  if (!existsSync(file)) return "error";
  const tests = JSON.parse(readFileSync(file, "utf8")).results.tests;
  if (tests.length === 0) return "error";
  if (tests.some((t) => t.status === "failed")) return "fail";
  if (tests.every((t) => t.status === "passed")) return "pass";
  return "error";
}

const { values } = parseArgs({
  options: {
    tool: { type: "string", multiple: true },
    scenario: { type: "string", multiple: true },
    variant: { type: "string", default: "all" },
    reps: { type: "string", default: "1" },
    from: { type: "string", default: "1" },
  },
});
const tools = values.tool?.includes("all") || !values.tool ? TOOLS : values.tool;
const scenarios =
  !values.scenario || values.scenario.includes("all")
    ? loadConfig().scenarios.map((s) => s.id)
    : values.scenario;
const variants = values.variant === "all" ? VARIANTS : values.variant.split(",");
const env = loadEnv();

for (const tool of tools)
  for (const id of scenarios)
    for (const variant of variants)
      for (let rep = Number(values.from); rep < Number(values.from) + Number(values.reps); rep++) {
        const s = scenario(id);
        const out = join(RESULTS, "runs", tool, s.app, s.name, variant, String(rep));
        if (existsSync(join(out, "meta.json"))) {
          console.log(`skip ${out} (done)`);
          continue;
        }
        mkdirSync(out, { recursive: true });
        resetApp(s);
        setVariant(null);
        const auth = await login(s);
        setVariant(buildVariant(s, variant));
        const started = Date.now();
        const code = await runTool(tool, s, out, auth, env);
        const finished = Date.now();
        setVariant(null);
        const observed = verdict(out);
        const meta = {
          tool,
          scenario: id,
          variant,
          rep,
          expected: variant === "mutant" ? "fail" : "pass",
          observed,
          exitCode: code,
          wallMs: finished - started,
          model: tool === "playwright" ? null : MODEL,
          startedAt: new Date(started).toISOString(),
          usage: existsSync(join(out, "usage.json")) ? JSON.parse(readFileSync(join(out, "usage.json"), "utf8")) : null,
        };
        writeFileSync(join(out, "meta.json"), JSON.stringify(meta, null, 2));
        console.log(`${tool} ${id} ${variant} #${rep}: expected ${meta.expected}, observed ${observed} (${Math.round(meta.wallMs / 1000)}s)`);
      }
