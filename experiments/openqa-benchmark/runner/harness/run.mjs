#!/usr/bin/env node
// Run tool × scenario × version × repetition across lanes (one isolated SUT copy per lane).
//
//   node harness/run.mjs --tool playwright --variant all --reps 3 --lane-start 1
//
// Needs the lanes started with sut/up.sh <app> <lane>; this script starts their proxies.
// Jobs run rep 1 for everything first, then rep 2, then rep 3. Finished runs are skipped.
// Each run writes results/runs/<tool>/<app>/<name>/<variant>/<rep>/.
import { openQa } from "./open-qa.mjs";
import { loadavg } from "node:os";
import { spawn, execFileSync } from "node:child_process";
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
const TOOLS = ["playwright", "browser-use", "open-qa", "open-qa-replay", "open-qa-recording"];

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
    child.on("error", (error) => {
      clearTimeout(timer);
      writeFileSync(logFile, error.message);
      resolve(null);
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

const TIMEOUT_MS = { "open-qa-recording": 1200000, "open-qa": 1200000, "open-qa-replay": 1200000, playwright: 5 * 60_000, "browser-use": 20 * 60_000 };

async function runTool(tool, s, l, out) {
  const log = join(out, "tool.log");
  const common = { STORAGE_STATE: l.auth, CTRF_DIR: out, BASE_URL: l.url };
  const timeout = TIMEOUT_MS[tool];
  switch (tool) {
    case "open-qa-recording":
    case "open-qa":
    case "open-qa-replay":
      return openQa(tool,s,l,out,values.runtime,exec,timeout);
    case "playwright": {
      const spec = join(ROOT, "tests", tool, s.app, `${s.name}.spec.ts`);
      if (!existsSync(spec)) throw new Error(`No frozen ${tool} spec: ${spec}`);
      return exec("npx", ["playwright", "test", "-c", "tools/playwright/playwright.config.ts", spec], common, log, timeout);
    }
    case "browser-use":
      return withCdpBrowser(l, (cdp) =>
        exec(process.env.OQA_BROWSERUSE_PYTHON ?? join(ROOT, ".venv/bin/python"), [
          join(process.env.OQA_RUNNER, "browseruse-meter.py"),
          "tools/browser-use/run.py",
          "--requirement", s.file,
          "--cdp-url", cdp,
          "--base-url", l.url,
          "--out", out,
          "--model", MODEL,
        ], {
          OPENAI_BASE_URL: process.env.OPENAI_URL,
          ANONYMIZED_TELEMETRY: "false",
          BROWSER_USE_NO_UPDATE_CHECK: "1",
        }, log, timeout)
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
    runtime: {type:"string", default:"pi"},
    "rep-start": {type:"string", default:"1"},
    "lane-start": { type: "string", default: "0" },
  },
});
if (!["pi","claude"].includes(values.runtime)) throw Error("Unknown runtime");
const tools = values.tool?.includes("all") || !values.tool ? TOOLS : values.tool;
const ids =
  !values.scenario || values.scenario.includes("all")
    ? loadConfig().scenarios.map((s) => s.id)
    : values.scenario;
const variants = values.variant === "all" ? VARIANTS : values.variant.split(",");
if (tools.some((tool) => !TOOLS.includes(tool))) throw Error("Unknown benchmark tool");
if (tools.some((tool) => tool !== "playwright") &&
    (!process.env.OPENAI_URL || !process.env.OPENAI_API_KEY)) {
  throw Error("Set OPENAI_URL and OPENAI_API_KEY in the environment");
}
if (!process.env.OQA_WORKDIR || !process.env.OQA_RUNNER) throw Error("Use runner/phase-run.py");

const queues = {};
for (let rep = Number(values["rep-start"]); rep <= Number(values.reps); rep++)
  for (const tool of tools)
    for (const id of ids)
      for (const variant of variants) {
        const s = scenario(id);
        const out = join(process.env.OQA_RUNS ?? join(RESULTS,"runs"), tool, s.app, s.name, variant, String(rep));
        if (existsSync(join(out, "meta.json")) || existsSync(join(out, ".claim"))) continue;
        (queues[s.app] ??= []).push({ tool, s, variant, rep, out });
      }
const total = Object.values(queues).reduce((a, q) => a + q.length, 0);
console.log(`${total} runs queued: ${Object.entries(queues).map(([a, q]) => `${a} ${q.length}`).join(", ")}`);

function hostLoad() {
  const [oneMinute, fiveMinutes, fifteenMinutes] = loadavg();
  const availableMiB = Number(readFileSync("/proc/meminfo","utf8").match(/^MemAvailable:\s+(\d+)/m)[1])/1024;
  const swapInPages = Number(readFileSync("/proc/vmstat","utf8").match(/^pswpin (\d+)$/m)[1]);
  return { oneMinute, fiveMinutes, fifteenMinutes, availableMiB, swapInPages };
}
async function waitForQuietHost(tool){
  if(!["open-qa-replay","playwright","browser-use"].includes(tool))return;
  while(true){
    const metrics=hostLoad();
    if(metrics.oneMinute<=12 && metrics.availableMiB>=4096)return;
    await new Promise(resolve=>setTimeout(resolve,5000));
  }
}
const proxies = [];
let done = 0;
async function worker(l, queue) {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const { tool, s, variant, rep, out } = job;
    if(["open-qa","open-qa-replay","open-qa-recording","browser-use"].includes(tool) && values.runtime === "pi"){
      const spend=JSON.parse(execFileSync("python3",[join(process.env.OQA_RUNNER,"budget.py")],{encoding:"utf8"}));
      if(spend.total >= spend.launchLimit){console.log("Stopped at shared spending threshold");return;}
    }
    await waitForQuietHost(tool);
    const available=Number(readFileSync("/proc/meminfo","utf8").match(/^MemAvailable:\s+(\d+)/m)[1])/1024;
    if(available < 3072){console.log("Paused before launch below 3 GiB available");return;}
    mkdirSync(out, { recursive: true });
    // Claim the run so several harness processes can share one queue on different lanes.
    try {
      mkdirSync(join(out, ".claim"));
    } catch {
      continue;
    }
    const setupLoad = hostLoad();
    try {
      resetApp(s, l);
      setVariant(l, null);
      await login(s, l);
      setVariant(l, buildVariant(s, variant));
      await waitForQuietHost(tool);
      const startLoad = hostLoad();
      const started = Date.now();
      const code = await runTool(tool, s, l, out);
      const finished = Date.now();
      const finishLoad = hostLoad();
      setVariant(l, null);
      const { observed, failedStep } = verdict(out);
      const meta = {
        ...(existsSync(join(out,"timing.json")) ? JSON.parse(readFileSync(join(out,"timing.json"))) : {}),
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
        loadAverage: {start:startLoad,finish:finishLoad},
        swapInPagesDuringRun:finishLoad.swapInPages-startLoad.swapInPages,
        wallMs: finished - started,
        finishedAt: new Date(finished).toISOString(),
        model: tool === "playwright" ? null : tool.startsWith("open-qa") && values.runtime === "claude" ? "Claude subscription" : MODEL,
        startedAt: new Date(started).toISOString(),
        usage: existsSync(join(out, "usage.json")) ? JSON.parse(readFileSync(join(out, "usage.json"), "utf8")) : null,
      };
      writeFileSync(join(out, "meta.json"), JSON.stringify(meta, null, 2));
      done++;
      console.log(`[${done}/${total}] ${l.app}-${l.n} ${tool} ${s.name} ${variant} #${rep}: expected ${meta.expected}, observed ${observed}${failedStep ? ` @${failedStep}` : ""} (${Math.round(meta.wallMs / 1000)}s)`);
    } catch (error) {
      // Preserve the attempt for a separately documented environment rerun.
      console.log(`[setup error] ${l.app}-${l.n} ${tool} ${s.name} ${variant} #${rep}: ${error.message.split("\n")[0]}`);
      writeFileSync(join(out, "setup-error.txt"), String(error.stack));
      writeFileSync(join(out,"meta.json"),JSON.stringify({tool,scenario:s.id,variant,rep,lane:l.app+"-"+l.n,expected:variant==="mutant"?"fail":"pass",observed:"error",failedStep:null,bugStep:s.bugStep,exitCode:null,wallMs:0,startedAt:new Date().toISOString(),phase:"setup",loadAverage:{start:setupLoad,finish:hostLoad()},usage:null},null,2));
    }
  }
}

const lanes = [];
for (const [app, queue] of Object.entries(queues))
  for (let n = Number(values["lane-start"]); n < Number(values["lane-start"]) + Number(values.lanes); n++) {
    const l = lane(app, n);
    setVariant(l, null);
    if (process.env.OQA_PERSISTENT_PROXY !== "1") proxies.push(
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
