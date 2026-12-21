const packageBase = (base, config) => {
  const [name, ...rest] = base.split("/");
  return [config.packageNames?.[name] ?? name, ...rest].join("/");
};
import { verifyStudio } from "./studio-smoke.mjs";
import process from "node:process";
import console from "node:console";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
const execute = promisify(execFile);
const release = JSON.parse(await readFile("release.json", "utf8"));
const { scope, bin } = release;
const consumer = process.cwd();
process.chdir(await mkdtemp(path.join(consumer, "smoke-")));
const { compile, parseFlow, runFlow } = await import(
  `${scope}/${packageBase("qa-engine", release)}`
);
const { FakeClock, FakeExecutor, FakeStage, FakeHooks, MemoryRunStore, ScriptedRuntime } =
  await import(`${scope}/${packageBase("qa-engine", release)}/testing`);
const flow = {
  key: "package.smoke",
  name: "Package smoke",
  story: "A visitor opens a page",
  actors: { visitor: { views: ["web"] } },
  views: { web: { surface: "web", start: "/" } },
  steps: [{ id: "open", do: "Open the page" }],
};
const store = new MemoryRunStore();
const clock = new FakeClock();
let id = 0;
const result = await runFlow(compile(parseFlow(flow)), {
  executor: new FakeExecutor(),
  placement: "local-host",
  connectStage: () => new FakeStage(clock),
  runtime: new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]),
  hooks: new FakeHooks(),
  store,
  clock,
  ids: { next: (prefix) => `${prefix}-${++id}` },
  leases: {
    acquire: async (spec) => ({ id: "lease", runId: spec.runId, actor: spec.actor, resources: {} }),
    release: async () => {},
  },
  target: { url: "https://example.test" },
  brief: { qaMd: "Synthetic package verification" },
  artifacts: (runId) => ({ type: "directory", path: `runs/${runId}` }),
  eventGraceMs: 0,
});
assert.equal(result.verdict, "passed");
assert.equal((await store.listRuns(10)).length, 1);
const cli = path.join(consumer, "node_modules/.bin", bin);
assert.match((await execute(cli, ["--help"])).stdout, /validate/);
await mkdir("flows", { recursive: true });
await writeFile("flows/smoke.flow.yaml", JSON.stringify(flow));
await execute(cli, ["validate", "flows", "--root", "flows"]);
await execute(cli, ["demo-data", path.resolve("demo")]);
assert.match(await readFile("demo/runs/demo-single/report.html", "utf8"), /<html/);
const qaSource = new URL(
  "../",
  import.meta.resolve(`${scope}/${packageBase("qa", release)}/hooks`)
);
const { loadFlow, loadFlows, loadFlowDocument, loadFlowDocuments } = await import(
  `${scope}/${packageBase("qa", release)}/flows`
);
const { assertPublishableRuns } = await import(
  `${scope}/${packageBase("qa", release)}/publication-check`
);
assert.deepEqual(
  (await loadFlows(path.resolve("flows"))).map((flow) => flow.key),
  ["package.smoke"]
);
const loaded = await loadFlowDocument(path.resolve("flows/smoke.flow.yaml"), path.resolve("flows"));
assert.equal(loaded.definitions.flow.source, "smoke.flow.yaml");
assert.equal((await loadFlowDocuments(path.resolve("flows"))).length, 1);
await writeFile(
  "flows/program.flow.ts",
  `import { defineFlow } from "${scope}/${packageBase("qa-engine", release)}";
export default defineFlow({ key: "package.program", name: "Program", story: "Packaged TS flow",
actors: { visitor: {} }, views: {}, async run(ctx) { await ctx.visitor.tool("view_list", {}); } });`
);
await execute(cli, ["validate", "flows/program.flow.ts", "--root", "flows"]);
if (process.platform === "linux") {
  const program = await loadFlow(path.resolve("flows/program.flow.ts"), path.resolve("flows"));
  let calls = 0;
  await program.run({
    signal: new globalThis.AbortController().signal,
    expect: {},
    together: async () => [],
    visitor: {
      tool: async (name) => {
        assert.equal(name, "view_list");
        calls++;
        return { ok: true, data: {} };
      },
    },
  });
  assert.equal(calls, 1);
  console.log("Program flow sandbox run passed.");
} else {
  console.log("已略過 program flow sandbox run：需要 Linux；TS validate 已完成。");
}
const { FileRunStore } = await import(new URL("adapters/file-run-store.js", qaSource));
const { generateReport } = await import(new URL("report/generate.js", qaSource));
const publicationRoot = path.resolve("publication");
const publicationStore = new FileRunStore(publicationRoot);
await publicationStore.createRun({ id: "checked", flow: "synthetic", startedAt: 0 });
const publicationDirectory = path.join(publicationRoot, "runs/checked");
const syntheticSecret = "synthetic-installed-publication-secret";
await writeFile(
  path.join(publicationDirectory, "report.html"),
  Buffer.from(syntheticSecret).toString("base64")
);
const blocked = { message: "Artifact publication check failed; upload blocked" };
await assert.rejects(assertPublishableRuns(publicationRoot, []), blocked);
const receipt = {
  status: "passed",
  files: {},
  findings: [],
  findingsSha256: createHash("sha256").update("[]").digest("hex"),
};
for (const file of ["events.ndjson", "report.html"])
  receipt.files[file] = createHash("sha256")
    .update(await readFile(path.join(publicationDirectory, file)))
    .digest("hex");
await publicationStore.recordArtifactScan("checked", receipt);
await assertPublishableRuns(publicationRoot, []);
await assert.rejects(assertPublishableRuns(publicationRoot, new Set([syntheticSecret])), blocked);
await writeFile(path.join(publicationDirectory, "report.html"), "changed");
await assert.rejects(assertPublishableRuns(publicationRoot, []), blocked);
await publicationStore.recordArtifactScan("checked", {
  status: "secret-leak",
  files: {},
  findings: [],
});
await assert.rejects(assertPublishableRuns(publicationRoot, []), blocked);
console.log("Installed public flow readers and artifact publication gate passed.");
const local = new FileRunStore(path.resolve("demo"));
const [record] = await store.listRuns(10);
await local.createRun(record.run);
await local.appendEvents(record.run.id, record.events);
await local.finishRun(record.run.id, record.result);
await generateReport(path.resolve("demo"), record.run.id);
assert.match(await readFile(`demo/runs/${record.run.id}/report.html`, "utf8"), /<html/);
const { bundleStage } = await import(`${scope}/${packageBase("qa-stage", release)}/bundle`);
await bundleStage(path.resolve("stage-bundle"));
for (const name of [
  "qa-agents",
  "qa-inspect",
  "qa-inspect/server",
  "qa-inspect/diagnostics",
  "qa-inspect/vocabulary",
  "qa-replay",
  "qa-replay/alignment",
  "qa-replay/resources",
  "qa-replay/isolated-surface",
  "qa/postgres",
  "qa/credentials",
  "qa/hooks",
  "qa/server",
  "qa/gcs",
  "qa/worker",
  "qa/draft",
  "qa/leases",
  "qa/operations",
  "qa/publication-check",
  "qa/flows",
])
  await import(`${scope}/${packageBase(name, release)}`);
const { build } = await import("esbuild");
await build({
  stdin: {
    contents: `export * from "${scope}/${packageBase("qa-replay", release)}/player"; export * from "${scope}/${packageBase("qa-inspect", release)}";`,
    resolveDir: consumer,
  },
  bundle: true,
  platform: "browser",
  outfile: "player.js",
});
const { chromium } = await import("playwright");
await verifyStudio(
  fileURLToPath(import.meta.resolve(`${scope}/${packageBase("qa-studio", release)}/cli`)),
  path.resolve("demo"),
  chromium
);
console.log(
  "Fake local run/report, CLI validation/demo, export imports, stage bundle, replay browser bundle and installed Studio passed."
);
