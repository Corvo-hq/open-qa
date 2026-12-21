#!/usr/bin/env node
// Summarize results/runs/**/meta.json per tool: confusion matrix (RQ1/RQ2), agreement across
// repetitions (RQ3), wall time and tokens (RQ5). Writes results/summary.json and prints a table.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RESULTS } from "../harness/lib.mjs";

// Kimi-K3.1-Pro list price, USD per 1M tokens (platform.kimi.ai/docs/pricing/chat).
const PRICE = { input: 2, cached: 0.2, output: 10 };

function metas(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...metas(path));
    else if (name === "meta.json") out.push(JSON.parse(readFileSync(path, "utf8")));
  }
  return out;
}

function tokens(meta) {
  const u = meta.usage;
  if (!u) return null;
  if ("totalPromptTokens" in u) // Midscene agent.metrics
    return { input: u.totalPromptTokens, cached: u.totalCachedInput ?? 0, output: u.totalCompletionTokens };
  if ("input" in u) // Browser Use usage
    return { input: u.input, cached: u.cache_read ?? 0, output: u.output }; // input already counts cache reads
  return null;
}

function usd(t) {
  return ((t.input - t.cached) * PRICE.input + t.cached * PRICE.cached + t.output * PRICE.output) / 1e6;
}

// Wilson 95% interval for a proportion.
function wilson(k, n) {
  if (!n) return null;
  const z = 1.96, p = k / n, d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d, h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const runs = metas(join(RESULTS, "runs"));
const summary = {};
for (const tool of [...new Set(runs.map((r) => r.tool))].sort()) {
  const mine = runs.filter((r) => r.tool === tool);
  const m = { tp: 0, fn: 0, tn: 0, fp: 0, error: 0 };
  for (const r of mine) {
    if (r.observed === "error") m.error++;
    else if (r.expected === "fail") r.observed === "fail" ? m.tp++ : m.fn++;
    else r.observed === "pass" ? m.tn++ : m.fp++;
  }
  const groups = Object.groupBy(mine, (r) => `${r.scenario}|${r.variant}`);
  const multi = Object.values(groups).filter((g) => g.length > 1);
  const consistent = multi.filter((g) => new Set(g.map((r) => r.observed)).size === 1).length;
  const t = mine.map(tokens).filter(Boolean);
  summary[tool] = {
    runs: mine.length,
    ...m,
    sensitivity: m.tp + m.fn ? m.tp / (m.tp + m.fn) : null,
    sensitivityCI: wilson(m.tp, m.tp + m.fn),
    specificity: m.tn + m.fp ? m.tn / (m.tn + m.fp) : null,
    specificityCI: wilson(m.tn, m.tn + m.fp),
    agreement: multi.length ? consistent / multi.length : null,
    medianWallS: median(mine.map((r) => r.wallMs / 1000)),
    meanTokens: t.length ? Math.round(t.reduce((a, x) => a + x.input + x.output, 0) / t.length) : null,
    meanUsd: t.length ? t.reduce((a, x) => a + usd(x), 0) / t.length : null,
  };
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
}

writeFileSync(join(RESULTS, "summary.json"), JSON.stringify(summary, null, 2));
const pct = (x) => (x == null ? "-" : `${Math.round(x * 100)}%`);
console.log("tool          runs  TP FN TN FP err  sens  spec  agree  wall(s)  tokens    USD");
for (const [tool, s] of Object.entries(summary))
  console.log(
    `${tool.padEnd(12)} ${String(s.runs).padStart(5)} ${[s.tp, s.fn, s.tn, s.fp, s.error].map((n) => String(n).padStart(2)).join(" ")}  ` +
      `${pct(s.sensitivity).padStart(4)}  ${pct(s.specificity).padStart(4)}  ${pct(s.agreement).padStart(5)}  ` +
      `${String(Math.round(s.medianWallS ?? 0)).padStart(7)}  ${String(s.meanTokens ?? "-").padStart(7)}  ${s.meanUsd == null ? "-" : s.meanUsd.toFixed(3)}`
  );
