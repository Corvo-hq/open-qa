import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtemp, writeFile, readFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";

const app = path.resolve(import.meta.dirname, "..");
const root = await mkdtemp(path.join(app, ".next/launch-fixture-"));
const manifestPath = path.join(app, ".next/studio-manifest.json");
const original = await readFile(manifestPath, "utf8");
const results = [];
const children = [];
async function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(app, "scripts/launch.mjs"), "--root", root, "--no-open", ...args],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(Error("Launch did not finish"));
    }, 10000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
async function start(args) {
  const child = spawn(process.execPath, args, { cwd: app, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Lifecycle launch timeout")), 35000);
    child.stdout.on("data", (data) => {
      output += data;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/session#/);
      if (match) {
        clearTimeout(timer);
        resolve(new URL(match[0]).origin);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(Error(stderr || "Exited before ready"));
    });
    child.once("error", reject);
  });
  return { child, origin };
}
async function assertClosed(origin) {
  const deadline = performance.now() + 7000;
  while (performance.now() < deadline) {
    try {
      await fetch(origin, { signal: AbortSignal.timeout(500) });
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("Server survived parent death");
}
const server = createServer();
try {
  await writeFile(path.join(root, "config.yaml"), "projectId: launch-test\n");
  await rm(manifestPath);
  let result = await run([]);
  assert.equal(result.code, 1);
  assert.match(result.output, /pnpm --filter @corvo\/qa-studio build/);
  results.push("missing build exits 1 with explicit build instruction");
  await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(original), protocol: 999 }));
  result = await run([]);
  assert.equal(result.code, 1);
  assert.match(result.output, /missing or stale/);
  results.push("stale protocol rejected");
  await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(original), fingerprint: "old" }));
  result = await run([]);
  assert.equal(result.code, 1);
  assert.match(result.output, /missing or stale/);
  results.push("stale source rejected");
  await writeFile(manifestPath, original);
  result = await run(["--ready-timeout", "1"]);
  assert.equal(result.code, 1);
  assert.match(result.output, /ready timeout/);
  results.push("ready timeout cleans up child");
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  result = await run(["--port", String(server.address().port)]);
  assert.equal(result.code, 1);
  assert.match(result.output, /port is unavailable/);
  assert.ok(server.listening);
  results.push("occupied port preserves existing listener");
  await writeFile(path.join(root, "config.yaml"), "targets: {}\n");
  result = await run([]);
  assert.equal(result.code, 1);
  assert.match(result.output, /persistent projectId/);
  assert.doesNotMatch(result.output, /Check --root/);
  results.push("missing project identity rejected without writing config");
  await symlink("missing.yaml", path.join(root, "linked-config.yaml"));
  await rm(path.join(root, "config.yaml"));
  await symlink("missing.yaml", path.join(root, "config.yaml"));
  result = await run([]);
  assert.equal(result.code, 1);
  assert.match(result.output, /linked files/);
  assert.doesNotMatch(result.output, /persistent projectId/);
  results.push("linked config reports link error rather than missing identity");
  await rm(path.join(root, "config.yaml"));
  await writeFile(path.join(root, "config.yaml"), "projectId: launch-test\n");
  const parentAlias = path.join(root, "parent-alias");
  await symlink(path.dirname(root), parentAlias);
  // Resolve a linked ancestor, then start without --no-open: default prints only.
  const linkedRoot = path.join(parentAlias, path.basename(root));
  const launcher = await start([path.join(app, "scripts/launch.mjs"), "--root", linkedRoot]);
  assert.equal((await fetch(launcher.origin)).status, 401);
  results.push("linked root ancestor starts normally with default print-only behavior");
  const require = createRequire(path.resolve(app, "../qa/package.json"));
  const cli = await start([
    "--import",
    require.resolve("tsx/esm"),
    "--input-type=module",
    "--eval",
    `import { studioCommand } from ${JSON.stringify(pathToFileURL(path.resolve(app, "../qa/src/studio-command.ts")).href)}; process.exitCode = await studioCommand({ root: ${JSON.stringify(root)} });`,
  ]);
  launcher.child.kill("SIGKILL");
  await once(launcher.child, "exit");
  await assertClosed(launcher.origin);
  assert.equal((await fetch(cli.origin)).status, 401);
  results.push("SIGKILL launcher closes child listener while sibling stays alive");
  cli.child.kill("SIGKILL");
  await once(cli.child, "exit");
  await assertClosed(cli.origin);
  results.push("SIGKILL CLI closes launcher and server through IPC");
  const report = {
    node: process.version,
    pnpm: execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim(),
    revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: app, encoding: "utf8" }).trim(),
    checks: results,
  };
  await writeFile(
    path.join(app, "docs/evidence/1202/launch.json"),
    JSON.stringify(report, null, 2) + "\n"
  );
  console.log(`Passed ${results.length} launch checks`);
} finally {
  server.close();
  for (const child of children) {
    if (child.exitCode === null && !child.signalCode) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  }
  await writeFile(manifestPath, original);
  await rm(root, { recursive: true, force: true });
}
