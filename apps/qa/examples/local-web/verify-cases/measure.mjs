// Run with Node's tsx loader, from the CLI workspace. Reports are written outside the repo.
import { mkdtemp, writeFile, mkdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import process from "node:process";
import console from "node:console";
import { bad, good, helpers } from "./cases.mjs";
import { startOrders } from "./server.mjs";
import { verifyPlaywright } from "../../../src/playwright/verify.ts";
if (!process.argv[2]) throw Error("Pass a directory for the matrix and JSON evidence");
const output = resolve(process.argv[2]);
const withBroken = process.env.WORKSHOP_KNOWN_BROKEN !== "0";
process.env.WORKSHOP_REVIEW_MODE = "1";
process.env.WORKSHOP_OPTIONAL = "1";
const fixture = await mkdtemp(join(tmpdir(), "workshop-cases-"));
const normal = await startOrders(false),
  broken = await startOrders(true);
const runner = dirname(fileURLToPath(import.meta.resolve("playwright/package.json")));
const rows = [];
const jobs = [
  ...bad.map((c) => ({ ...c, group: "bad" })),
  ...good.map((c) => ({ ...c, group: "good" })),
];
const config = join(fixture, "playwright.config.ts");
const limit = Number(process.env.WORKSHOP_WORKERS || 2);
const selected = process.argv.slice(3);
if (!Number.isInteger(limit) || limit < 1)
  throw Error("WORKSHOP_WORKERS must be a positive integer");
if (bad.length !== 40 || good.length !== 21 || new Set(jobs.map((c) => c.name)).size !== 61)
  throw Error("The review matrix must contain 40 distinct negative and 21 distinct positive cases");
if (selected.some((name) => !jobs.some((c) => c.name === name)))
  throw Error("Unknown case requested");
async function direct(spec, url) {
  return new Promise((res, rej) => {
    const child = spawn(
      process.execPath,
      [
        join(runner, "cli.js"),
        "test",
        spec,
        "-c",
        config,
        "--reporter=json",
        "--workers=1",
        "--retries=0",
        "--output=" + join(output, "artifacts", spec.split("/").at(-1)),
      ],
      {
        env: { ...process.env, PLAYWRIGHT_BASE_URL: url, WORKSHOP_REVIEW_MODE: "" },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let stdout = "";
    child.stdout.on("data", (s) => (stdout += s));
    child.stderr.resume();
    child.on("error", rej);
    child.on("close", (code) => {
      try {
        const r = JSON.parse(stdout);
        const tests = [];
        function collect(suite) {
          for (const s of suite.specs ?? [])
            for (const t of s.tests) tests.push({ title: s.title, status: t.results[0]?.status });
          for (const s of suite.suites ?? []) collect(s);
        }
        collect(r);
        res({ code, tests, errors: r.errors });
      } catch (e) {
        rej(e);
      }
    });
  });
}
try {
  await mkdir(output, { recursive: true });
  await mkdir(join(fixture, "node_modules"));
  await symlink(runner, join(fixture, "node_modules/playwright"), "dir");
  await writeFile(
    config,
    `export default {testDir:".",retries:0,timeout:8000,expect:{timeout:1000},workers:1,use:{actionTimeout:1400,baseURL:process.env.PLAYWRIGHT_BASE_URL??${JSON.stringify(normal.url)}}};`
  );
  await writeFile(
    join(fixture, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { paths: { "@examples/*": ["./*"] } } })
  );
  for (const [file, source] of Object.entries(helpers))
    await writeFile(join(fixture, file), source);
  for (const c of jobs) await writeFile(join(fixture, c.name + ".spec.ts"), c.source);
  const pending = jobs.filter((c) => !selected.length || selected.includes(c.name));
  const work = async () => {
    while (pending.length) {
      const c = pending.shift();
      const spec = join(fixture, c.name + ".spec.ts");
      const start = Date.now();
      const { report } = await verifyPlaywright(spec, {
        config,
        brokenUrl: withBroken ? [broken.url] : [],
        out: join(output, c.name + ".json"),
      });
      const elapsedMs = Date.now() - start;
      const healthy = await direct(spec, normal.url),
        faulty = await direct(spec, broken.url);
      const row = {
        group: c.group,
        name: c.name,
        accepted: report.passed,
        elapsedMs,
        healthy,
        faulty,
      };
      rows.push(row);
      await writeFile(join(output, c.name + ".result.json"), JSON.stringify(row, null, 2));
      console.log(c.group, c.name, report.passed, elapsedMs);
    }
  };
  const workers = await Promise.allSettled(Array.from({ length: limit }, work));
  const failure = workers.find((r) => r.status === "rejected");
  if (failure) throw failure.reason;
  await writeFile(
    join(output, "matrix.json"),
    JSON.stringify(
      rows.sort((a, b) => a.name.localeCompare(b.name)),
      null,
      2
    )
  );
  // These are measured limitations of the verifier, not exemptions in its implementation.
  const knownMisses = new Set(["mode-dependent-check"]);
  const knownRejections = new Set(["response-and-text", "cast-subject"]);
  const regressions = rows.filter(
    (row) =>
      row.healthy.code !== 0 ||
      row.healthy.errors.length ||
      row.faulty.errors.length ||
      (row.group === "good" &&
        (row.faulty.code !== 1 ||
          (withBroken && !row.accepted && !knownRejections.has(row.name)))) ||
      (row.group === "bad" && withBroken && row.accepted && !knownMisses.has(row.name))
  );
  console.log(
    "Bad cases accepted:",
    rows.filter((r) => r.group === "bad" && r.accepted).map((r) => r.name)
  );
  console.log(
    "Good cases rejected:",
    rows.filter((r) => r.group === "good" && !r.accepted).map((r) => r.name)
  );
  if (regressions.length)
    throw Error("Matrix regression: " + regressions.map((r) => r.name).join(", "));
} finally {
  await normal.close();
  await broken.close();
  await rm(fixture, { recursive: true, force: true });
}
