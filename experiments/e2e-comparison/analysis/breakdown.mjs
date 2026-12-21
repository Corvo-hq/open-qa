#!/usr/bin/env node
// Deeper cuts of results/runs/**/meta.json than summarize.mjs: valid detections (the same test
// passes the original), per app, per benign kind, per bug category, flaky groups, time and cost
// per correct verdict, and spec size. Prints Markdown; writes results/breakdown.md.
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { RESULTS, ROOT } from "../harness/lib.mjs";

const PRICE = { input: 2, cached: 0.2, output: 10 };
const NAME = { playwright: "L0", "playwright-kimi": "L0（Kimi 撰寫）", "pw-agents": "L1", "pw-agents-healed": "L1（驗收後）", midscene: "Midscene", "browser-use": "Browser Use" };

function metas(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...metas(path));
    else if (name === "meta.json") out.push(JSON.parse(readFileSync(path, "utf8")));
  }
  return out;
}
function usd(u) {
  if (!u) return 0;
  const t = "totalPromptTokens" in u
    ? { input: u.totalPromptTokens, cached: u.totalCachedInput ?? 0, output: u.totalCompletionTokens }
    : { input: u.input, cached: u.cache_read ?? 0, output: u.output };
  return ((t.input - t.cached) * PRICE.input + t.cached * PRICE.cached + t.output * PRICE.output) / 1e6;
}
const pct = (k, n) => (n ? `${Math.round((100 * k) / n)}%` : "-");
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]; };

// scenarios.yaml is simple enough to read line by line.
const scen = {};
let cur;
for (const line of readFileSync(join(ROOT, "scenarios.yaml"), "utf8").split("\n")) {
  let m;
  if ((m = line.match(/- id: (\S+)/))) scen[(cur = m[1])] = {};
  else if (cur && (m = line.match(/bugCategory: (\S+)/))) scen[cur].category = m[1];
  else if (cur && (m = line.match(/kind: ([\w-]+)/))) scen[cur].kind = m[1];
}

const runs = metas(join(RESULTS, "runs"));
const TOOLS = Object.keys(NAME).filter((t) => runs.some((r) => r.tool === t));
const verdict = (r) => {
  if (r.observed === "error") return "error";
  if (r.expected === "pass") return r.observed === "pass" ? "tn" : "fp";
  if (r.observed === "pass") return "fn";
  return r.failedStep && r.bugStep && r.failedStep < r.bugStep ? "early" : "tp";
};
for (const r of runs) { r.v = verdict(r); r.app = r.scenario.split("/")[0]; }
const of = (tool, f = () => true) => runs.filter((r) => r.tool === tool && f(r));
// The tool "can run" a scenario when the same test passes the original in at least 2 of 3 reps.
const passesOriginal = (tool, s) => of(tool, (r) => r.scenario === s && r.variant === "original" && r.v === "tn").length >= 2;
const valid = (r) => r.v === "tp" && passesOriginal(r.tool, r.scenario);

const out = [];
const table = (head, rows) => {
  out.push(`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`);
  for (const row of rows) out.push(`| ${row.join(" | ")} |`);
  out.push("");
};

out.push("## 有效偵測（同一支測試在原版通過，才算 mutant 被抓到）", "");
table(["工具", "可跑的情境（原版≥2/3 通過）", "抓到", "其中有效", "有效敏感度", "三版本皆判對的情境"],
  TOOLS.map((t) => {
    const ss = Object.keys(scen);
    const ok = ss.filter((s) => passesOriginal(t, s));
    const tp = of(t, (r) => r.v === "tp").length;
    const v = of(t, valid).length;
    const full = ss.filter((s) => {
      const maj = (variant, want) => of(t, (r) => r.scenario === s && r.variant === variant && want.includes(r.v)).length >= 2;
      return maj("original", ["tn"]) && maj("benign", ["tn"]) && maj("mutant", ["tp"]);
    });
    return [NAME[t], `${ok.length} / 12`, tp, v, pct(v, 36), `${full.length} / 12`];
  }));

out.push("## 依 app", "");
table(["工具", "BookStack 有效敏感度", "BookStack 特異度", "Invoice Ninja 有效敏感度", "Invoice Ninja 特異度"],
  TOOLS.map((t) => [NAME[t], ...["bookstack", "invoiceninja"].flatMap((a) => {
    const neg = of(t, (r) => r.app === a && r.expected === "pass");
    return [pct(of(t, (r) => r.app === a && valid(r)).length, 18), pct(neg.filter((r) => r.v === "tn").length, neg.length)];
  })]));

out.push("## 誤報出在哪個版本", "");
const kinds = [...new Set(Object.values(scen).map((s) => s.kind))];
table(["工具", "原版誤報 / 36", ...kinds.map((k) => `良性 ${k}`)],
  TOOLS.map((t) => [NAME[t], of(t, (r) => r.variant === "original" && r.v === "fp").length,
    ...kinds.map((k) => {
      const b = of(t, (r) => r.variant === "benign" && scen[r.scenario].kind === k);
      return `${b.filter((r) => r.v === "fp").length} / ${b.length}`;
    })]));
out.push("良性多出來的誤報（良性誤報 − 原版誤報）才是 UI 變更造成的；其餘是工具本身在原版就會失敗。", "");

out.push("## 依 bug 類型（有效偵測）", "");
const cats = [...new Set(Object.values(scen).map((s) => s.category))];
table(["工具", ...cats.map((c) => `${c}（${Object.values(scen).filter((s) => s.category === c).length * 3} 次）`)],
  TOOLS.map((t) => [NAME[t], ...cats.map((c) => {
    const n = Object.values(scen).filter((s) => s.category === c).length * 3;
    const v = of(t, (r) => scen[r.scenario].category === c && valid(r)).length;
    return `${v}（${pct(v, n)}）`;
  })]));

out.push("## 3 次結果不一致的組合", "");
for (const t of TOOLS) {
  const g = Object.groupBy(of(t), (r) => `${r.scenario} ${r.variant}`);
  const bad = Object.entries(g).filter(([, rs]) => new Set(rs.map((r) => r.observed)).size > 1)
    .map(([k, rs]) => `${k}（${rs.sort((a, b) => a.rep - b.rep).map((r) => r.observed).join("/")}）`);
  out.push(`- ${NAME[t]}：${bad.length ? bad.join("、") : "無"}`);
}
out.push("");

out.push("## 時間與成本", "");
table(["工具", "中位秒", "p90 秒", "最長秒", "總時數", "總成本 USD", "每個有效偵測 USD", "每個正確判定 USD"],
  TOOLS.map((t) => {
    const rs = of(t), w = rs.map((r) => r.wallMs / 1000);
    const cost = rs.reduce((a, r) => a + usd(r.usage), 0);
    const correct = rs.filter((r) => r.v === "tn" || valid(r)).length;
    const v = of(t, valid).length;
    return [NAME[t], Math.round(q(w, 0.5)), Math.round(q(w, 0.9)), Math.round(Math.max(...w)),
      (w.reduce((a, x) => a + x, 0) / 3600).toFixed(1), cost ? cost.toFixed(2) : "-",
      cost && v ? (cost / v).toFixed(3) : "-", cost && correct ? (cost / correct).toFixed(3) : "-"];
  }));

out.push("## 撰寫成本（測試本身的大小）", "");
const lines = (dir) => {
  const files = ["bookstack", "invoiceninja"].flatMap((a) =>
    Object.keys(scen).filter((s) => s.startsWith(a)).map((s) => join(ROOT, dir, `${s}.spec.ts`)).filter(existsSync));
  const ls = files.map((f) => readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).length);
  return `${files.length} 支，中位 ${q(ls, 0.5)} 行（${Math.min(...ls)}–${Math.max(...ls)}）`;
};
for (const t of ["playwright", "playwright-kimi", "pw-agents", "pw-agents-healed"])
  if (existsSync(join(ROOT, "tests", t))) out.push(`- ${NAME[t]}：${lines(`tests/${t}`)}`);
out.push("- Midscene、Browser Use：直接吃需求原文，沒有另寫的測試碼", "");

const md = out.join("\n");
writeFileSync(join(RESULTS, "breakdown.md"), md);
console.log(md);
