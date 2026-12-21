#!/usr/bin/env node
// L0 written by Kimi: the same authoring prompt the first L0 agents got (Claude subagents),
// run by Pi with Kimi-K3.1-Pro, one Pi session per app, so L0 and L1 share the model.
//
//   node tools/playwright-kimi/author.mjs --app bookstack --app invoiceninja
//
// Writes tests/playwright-kimi/<app>/<name>.spec.ts and <app>/_author.json (time, tokens, reply).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ROOT, loadConfig } from "../../harness/lib.mjs";
import { piHome, runPi } from "../pi.mjs";

const { values } = parseArgs({ options: { app: { type: "string", multiple: true } } });
const apps = values.app ?? ["bookstack", "invoiceninja"];

await Promise.all(apps.map(async (app) => {
  const dir = join(ROOT, "tests/playwright-kimi", app);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(ROOT, ".cache", `scratch-${app}`), { recursive: true });
  const task = readFileSync(join(ROOT, "tools/playwright-kimi/prompts", `${app}.md`), "utf8");
  const run = await runPi(piHome(`l0-${app}`), task, { timeoutMs: 90 * 60_000 });
  const names = loadConfig().scenarios.filter((s) => s.id.startsWith(`${app}/`)).map((s) => s.id.split("/")[1]);
  const record = { app, ...run, toolCallCount: run.toolCalls.length, written: Object.fromEntries(names.map((n) => [n, existsSync(join(dir, `${n}.spec.ts`))])) };
  delete record.toolCalls;
  writeFileSync(join(dir, "_author.json"), JSON.stringify(record, null, 2));
  console.log(`${app}: exit ${run.exitCode} in ${Math.round(run.wallMs / 60000)} min, ${record.toolCallCount} tool calls, written ${Object.values(record.written).filter(Boolean).length}/${names.length}`);
}));
