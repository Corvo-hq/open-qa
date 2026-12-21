#!/usr/bin/env node
// Run tool × scenario × version × repetition across lanes (one isolated SUT copy per lane).
//
//   node harness/run.mjs --tool midscene --tool browser-use --variant all --reps 3 --lanes 3
//
// Needs the lanes started with sut/up.sh <app> <lane>; this script starts their proxies.
// Jobs run rep 1 for everything first, then rep 2, then rep 3. Finished runs are skipped.
// Each run writes results/runs/<tool>/<app>/<name>/<variant>/<rep>/.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  RESULTS,
  ROOT,
  VARIANTS,
  buildVariant,
  lane,
  loadConfig,
  login,
  resetApp,
  scenario,
  setVariant,
} from "./lib.mjs";

export const MODEL = process.env.E2E_MODEL ?? "Kimi-K3.1-Pro";
// playwright-kimi and pw-agents-healed are the fair-comparison reruns: L0 written by Kimi, and L1
// accepted on the original (healed when it failed) before freezing. Not part of "all".
const TOOLS = ["playwright", "pw-agents", "midscene", "browser-use"];
const EXTRA_TOOLS = ["playwright-kimi", "pw-agents-healed"];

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

function exec(command, args, env, logFile, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, env: { ...process.env, ...env }, detached: true });
    const log = [];
    child.stdout.on("data", (d) => log.push(d));
    child.stderr.on("data", (d) => log.push(d));
    const timer = setTimeout(() => {
      log.push(Buffer.from(`\n[harness] killed after ${timeoutMs / 1000}s\n`));
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      writeFileSync(logFile, Buffer.concat(log));
      resolve(code);
    });
  });
}

async function withCdpBrowser(l, fn) {
  const { chromium } = await import("@playwright/test");
  const dir = join(RESULTS, ".profiles", `${l.app}-${l.n}`);
  rmSync(dir, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(dir, {
    headless: true,
    args: [`--remote-debugging-port=${l.cdpPort}`],
  });
  try {
    const state = JSON.parse(readFileSync(l.auth, "utf8"));
    await context.addCookies(state.cookies);
    // SPAs keep their session in localStorage: seed it per origin before the agent attaches.
    for (const origin of state.origins ?? []) {
      const page = await context.newPage();
      await page.goto(origin.origin + "/__harness_blank__").catch(() => {});
      await page.evaluate((items) => {
        for (const { name, value } of items) localStorage.setItem(name, value);
      }, origin.localStorage);
      await page.close();
    }
    // Open the start page in the tab the agent will use: the bug injector's state is per tab.
    const start = context.pages()[0] ?? (await context.newPage());
    await start.goto(l.url + "/");
    await start.waitForLoadState("networkidle").catch(() => {});
    return await fn(`http://127.0.0.1:${l.cdpPort}`);
  } finally {
    await context.close();
  }
}

const TIMEOUT_MS = { playwright: 5 * 60_000, "pw-agents": 5 * 60_000, "playwright-kimi": 5 * 60_000, "pw-agents-healed": 5 * 60_000, midscene: 20 * 60_000, "browser-use": 20 * 60_000 };

async function runTool(tool, s, l, out, env) {
  const log = join(out, "tool.log");
  const common = { STORAGE_STATE: l.auth, CTRF_DIR: out, BASE_URL: l.url };
  const timeout = TIMEOUT_MS[tool];
  switch (tool) {
    case "playwright":
    case "pw-agents":
    case "playwright-kimi":
    case "pw-agents-healed": {
      const spec = join(ROOT, "tests", tool, s.app, `${s.name}.spec.ts`);
      if (!existsSync(spec)) throw new Error(`No frozen ${tool} spec: ${spec}`);
      return exec("npx", ["playwright", "test", "-c", "tools/playwright/playwright.config.ts", spec], common, log, timeout);
    }
    case "midscene":
      return exec("npx", ["playwright", "test", "-c", "tools/midscene/playwright.config.ts"], {
        ...common,
        REQUIREMENT_FILE: s.file,
        MIDSCENE_RUN_DIR: join(out, "midscene"),
        MIDSCENE_MODEL_BASE_URL: env.OPENAI_BASE_URL,
        MIDSCENE_MODEL_API_KEY: env.OPENAI_API_KEY,
        MIDSCENE_MODEL_NAME: MODEL,
        MIDSCENE_MODEL_FAMILY: "kimi3",
      }, log, timeout);
    case "browser-use":
      return withCdpBrowser(l, (cdp) =>
        exec(join(ROOT, ".venv/bin/python"), [
          "tools/browser-use/run.py",
          "--requirement", s.file,
          "--cdp-url", cdp,
          "--base-url", l.url,
          "--out", out,
          "--model", MODEL,
        ], env, log, timeout)
      );
    default:
      throw new Error(`Unknown tool ${tool}`);
  }
}

/** Verdict and, when the tool says so, the requirement step where it failed. */
function verdict(out) {
  const file = join(out, "ctrf.json");
  if (!existsSync(file)) return { observed: "error", failedStep: null };
  const tests = JSON.parse(readFileSync(file, "utf8")).results.tests;
  if (tests.length === 0) return { observed: "error", failedStep: null };
  const failed = tests.find((t) => t.status === "failed");
  if (!failed) {
    return { observed: tests.every((t) => t.status === "passed") ? "pass" : "error", failedStep: null };
  }
  const step = failed.steps?.find((st) => st.status === "failed" && /^\d+\./.test(st.name));
  const text = `${failed.message ?? ""} ${failed.trace ?? ""}`;
  const match = step?.name.match(/^(\d+)\./) ?? text.match(/\bstep (\d+)\b/i);
  return { observed: "fail", failedStep: match ? Number(match[1]) : null };
}

const { values } = parseArgs({
  options: {
    tool: { type: "string", multiple: true },
    scenario: { type: "string", multiple: true },
    variant: { type: "string", default: "all" },
    reps: { type: "string", default: "1" },
    lanes: { type: "string", default: "1" },
    "lane-start": { type: "string", default: "0" },
  },
});
const tools = values.tool?.includes("all") || !values.tool ? TOOLS : values.tool;
const ids =
  !values.scenario || values.scenario.includes("all")
    ? loadConfig().scenarios.map((s) => s.id)
    : values.scenario;
const variants = values.variant === "all" ? VARIANTS : values.variant.split(",");
const env = loadEnv();

const queues = {};
for (let rep = 1; rep <= Number(values.reps); rep++)
  for (const tool of tools)
    for (const id of ids)
      for (const variant of variants) {
        const s = scenario(id);
        const out = join(RESULTS, "runs", tool, s.app, s.name, variant, String(rep));
        if (existsSync(join(out, "meta.json")) || existsSync(join(out, ".claim"))) continue;
        (queues[s.app] ??= []).push({ tool, s, variant, rep, out });
      }
const total = Object.values(queues).reduce((a, q) => a + q.length, 0);
console.log(`${total} runs queued: ${Object.entries(queues).map(([a, q]) => `${a} ${q.length}`).join(", ")}`);

const proxies = [];
let done = 0;
async function worker(l, queue) {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const { tool, s, variant, rep, out } = job;
    mkdirSync(out, { recursive: true });
    // Claim the run so several harness processes can share one queue on different lanes.
    try {
      mkdirSync(join(out, ".claim"));
    } catch {
      continue;
    }
    try {
      resetApp(s, l);
      setVariant(l, null);
      await login(s, l);
      setVariant(l, buildVariant(s, variant));
      const started = Date.now();
      const code = await runTool(tool, s, l, out, env);
      const finished = Date.now();
      setVariant(l, null);
      const { observed, failedStep } = verdict(out);
      const meta = {
        tool,
        scenario: s.id,
        variant,
        rep,
        lane: `${l.app}-${l.n}`,
        expected: variant === "mutant" ? "fail" : "pass",
        observed,
        failedStep,
        bugStep: s.bugStep ?? null,
        exitCode: code,
        wallMs: finished - started,
        model: tool === "playwright" ? null : MODEL,
        startedAt: new Date(started).toISOString(),
        usage: existsSync(join(out, "usage.json")) ? JSON.parse(readFileSync(join(out, "usage.json"), "utf8")) : null,
      };
      writeFileSync(join(out, "meta.json"), JSON.stringify(meta, null, 2));
      done++;
      console.log(`[${done}/${total}] ${l.app}-${l.n} ${tool} ${s.name} ${variant} #${rep}: expected ${meta.expected}, observed ${observed}${failedStep ? ` @${failedStep}` : ""} (${Math.round(meta.wallMs / 1000)}s)`);
    } catch (error) {
      // Setup failures (reset, login) leave no meta.json, so the run is retried next time.
      console.log(`[setup error] ${l.app}-${l.n} ${tool} ${s.name} ${variant} #${rep}: ${error.message.split("\n")[0]}`);
      writeFileSync(join(out, "setup-error.txt"), String(error.stack));
      rmSync(join(out, ".claim"), { recursive: true, force: true });
    }
  }
}

const lanes = [];
for (const [app, queue] of Object.entries(queues))
  for (let n = Number(values["lane-start"]); n < Number(values["lane-start"]) + Number(values.lanes); n++) {
    const l = lane(app, n);
    setVariant(l, null);
    proxies.push(
      spawn("node", ["sut/proxy.mjs", "--listen", String(l.proxyPort), "--upstream", l.upstream, "--state", l.state], {
        cwd: ROOT,
        stdio: "ignore",
      })
    );
    lanes.push([l, queue]);
  }
await new Promise((r) => setTimeout(r, 1000));
try {
  await Promise.all(lanes.map(([l, queue]) => worker(l, queue)));
} finally {
  for (const p of proxies) p.kill();
}
console.log(`finished ${done}/${total}`);
