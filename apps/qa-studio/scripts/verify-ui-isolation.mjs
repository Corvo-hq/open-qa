import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repo = path.resolve(import.meta.dirname, "../../..");
if (!process.argv[2]) throw new Error("Pass an empty isolation directory");
const target = path.resolve(process.argv[2]);
assert.ok(!target.startsWith(repo + path.sep), "Use a directory outside the checkout");
await mkdir(target, { recursive: true });
assert.deepEqual(await readdir(target), [], "Isolation directory must be empty");
const workspaces = new Map();
for (const group of ["apps", "packages"]) {
  for (const name of await readdir(path.join(repo, group))) {
    const relative = `${group}/${name}`;
    try {
      const pkg = JSON.parse(await readFile(path.join(repo, relative, "package.json"), "utf8"));
      workspaces.set(pkg.name, { relative, pkg });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
const selected = new Set();
function include(name) {
  assert.notEqual(name, "@corvo/ui", "Studio must not depend on @corvo/ui");
  const workspace = workspaces.get(name);
  assert.ok(workspace, `Missing workspace: ${name}`);
  if (selected.has(workspace.relative)) return;
  selected.add(workspace.relative);
  for (const [dependency, version] of Object.entries({
    ...workspace.pkg.dependencies,
    ...workspace.pkg.devDependencies,
  })) {
    if (version.startsWith("workspace:")) include(dependency);
  }
}
include("@corvo/qa-studio");
const roots = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".prettierignore",
  ".prettierrc",
  ".prettierrc.json",
  ".nvmrc",
]);
const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  {
    cwd: repo,
    encoding: "utf8",
  }
).split("\0");
for (const file of new Set(files)) {
  if (!roots.has(file) && ![...selected].some((root) => file.startsWith(root + "/"))) continue;
  if (file.split("/").some((part) => part.startsWith(".env")) || file.includes("/docs/evidence/"))
    continue;
  const destination = path.join(target, file);
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(path.join(repo, file), destination);
}
assert.ok(!(await readdir(path.join(target, "packages"))).includes("ui"));
const env = Object.fromEntries(
  ["PATH", "HOME", "LANG", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH"].flatMap((key) =>
    process.env[key] ? [[key, process.env[key]]] : []
  )
);
async function run(args, extra = {}) {
  const child = spawn("pnpm", args, { cwd: target, env: { ...env, ...extra }, stdio: "inherit" });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(code, 0, `pnpm ${args.join(" ")}`);
}
await run(["install", "--frozen-lockfile"]);
for (const command of ["lint", "check-types", "test", "build"])
  await run(["--filter", "@corvo/qa-studio", command]);
const app = path.join(target, "apps/qa-studio");
const { verifyBuild } = await import(pathToFileURL(path.join(app, "scripts/manifest.mjs")));
await verifyBuild(app);
const tokens = path.join(app, "src/ui/styles/tokens.css");
const original = await readFile(tokens, "utf8");
try {
  await writeFile(tokens, original + "\n");
  await assert.rejects(verifyBuild(app), /missing or stale/);
} finally {
  await writeFile(tokens, original);
}
await verifyBuild(app);
await run(["--filter", "@corvo/qa-studio", "exec", "node", "scripts/verify-browser.mjs"], {
  STUDIO_EVIDENCE_DIR: path.join(target, "evidence"),
  STUDIO_EVIDENCE_REVISION: execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repo,
    encoding: "utf8",
  }).trim(),
});
await writeFile(
  path.join(target, "isolation.json"),
  JSON.stringify(
    { workspaces: [...selected].sort(), hostUiPresent: false, checks: "passed" },
    null,
    2
  )
);
console.log(
  "Verified isolated Studio without @corvo/ui, including local UI fingerprint invalidation."
);
