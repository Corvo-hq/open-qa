#!/usr/bin/env node
// L1 with acceptance: each frozen generator spec is run once on the ORIGINAL app; one that fails
// goes to Playwright Test Agents' healer (run by Pi with Kimi, like the generator), then is run
// again and frozen. Specs that already pass are copied unchanged.
//
//   node tools/pw-agents/heal.mjs --lanes 2 [--lane-start 1]
//
// Writes tests/pw-agents-healed/<app>/<name>.spec.ts and <name>.heal.json.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, RESULTS, lane, loadConfig, login, resetApp, scenario, setVariant } from "../../harness/lib.mjs";
import { piHome, runPi } from "../pi.mjs";

const { values } = parseArgs({ options: { lanes: { type: "string", default: "1" }, "lane-start": { type: "string", default: "1" } } });
const healer = join(ROOT, "tools/pw-agents/agents/playwright-test-healer.md");
const healerPrompt = join(RESULTS, ".pi", "healer.md");
mkdirSync(join(RESULTS, ".pi"), { recursive: true });
writeFileSync(healerPrompt, readFileSync(healer, "utf8").replace(/^---[\s\S]*?\n---\n/, ""));

// Reset and sign in; the first login on a cold lane can time out, so retry it.
async function fresh(s, l) {
  for (let attempt = 1; ; attempt++) {
    try {
      resetApp(s, l);
      return await login(s, l);
    } catch (error) {
      if (attempt === 3) throw error;
      console.log(`${s.id}: setup failed (${error.message.split("\n")[0]}), retrying`);
    }
  }
}

async function passesOriginal(s, l, spec) {
  await fresh(s, l);
  const r = spawnSync("npx", ["playwright", "test", "-c", "tools/playwright/playwright.config.ts", spec], {
    cwd: ROOT, encoding: "utf8",
    env: { ...process.env, BASE_URL: l.url, STORAGE_STATE: l.auth, CTRF_DIR: join(RESULTS, ".pi", `ctrf-${l.app}-${l.n}`) },
  });
  const skipped = /\bskipped\b/.test(r.stdout) || /test\.fixme\(/.test(readFileSync(spec, "utf8"));
  return r.status === 0 && !skipped;
}

async function heal(s, l) {
  const from = join(ROOT, "tests/pw-agents", s.app, `${s.name}.spec.ts`);
  const rel = `tests/pw-agents-healed/${s.app}/${s.name}.spec.ts`;
  const spec = join(ROOT, rel);
  if (existsSync(join(ROOT, "tests/pw-agents-healed", s.app, `${s.name}.heal.json`))) return console.log(`skip ${s.id} (done)`);
  mkdirSync(join(ROOT, "tests/pw-agents-healed", s.app), { recursive: true });
  copyFileSync(from, spec);
  const record = { scenario: s.id, passedFirst: await passesOriginal(s, l, spec), healed: null, passedAfter: null };
  if (!record.passedFirst) {
    await fresh(s, l);
    const task = `Fix the failing test in ${rel}. Run and edit only that file. The user is already signed in. ` +
      "Do not read scenarios.yaml, variants/, .cache/benchmark/*/bugs/, results/, or any other directory under tests/.";
    const run = await runPi(piHome(`heal-${l.app}-${l.n}`, l), task, { systemPromptFile: healerPrompt });
    record.healed = { ...run, toolCallCount: run.toolCalls.length };
    record.passedAfter = await passesOriginal(s, l, spec);
  }
  writeFileSync(join(ROOT, "tests/pw-agents-healed", s.app, `${s.name}.heal.json`), JSON.stringify(record, null, 2));
  console.log(`${s.id}: ${record.passedFirst ? "passed as generated" : `healed → ${record.passedAfter ? "passes" : "STILL FAILS"}`}`);
}

const byApp = Object.groupBy(loadConfig().scenarios.map((x) => scenario(x.id)), (s) => s.app);
const proxies = [], lanes = [];
for (const [app, list] of Object.entries(byApp))
  for (let n = Number(values["lane-start"]); n < Number(values["lane-start"]) + Number(values.lanes); n++) {
    const l = lane(app, n);
    setVariant(l, null);
    proxies.push(spawn("node", ["sut/proxy.mjs", "--listen", String(l.proxyPort), "--upstream", l.upstream, "--state", l.state], { cwd: ROOT, stdio: "ignore" }));
    lanes.push([l, list]);
  }
await new Promise((r) => setTimeout(r, 1000));
try {
  await Promise.all(lanes.map(async ([l, list]) => { for (let s = list.shift(); s; s = list.shift()) await heal(s, l); }));
} finally {
  for (const p of proxies) p.kill();
}
