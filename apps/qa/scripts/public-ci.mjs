import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import path from "node:path";
import process from "node:process";
import { workspaces } from "./distribution-lib.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const phase = process.argv[2];
if (!["checks", "tests"].includes(phase)) throw new Error("Use checks or tests");
function run(cwd, args) {
  const result = spawnSync("pnpm", ["exec", ...args], { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
for (const workspace of workspaces) {
  const cwd = path.join(repo, workspace);
  if (phase === "checks") {
    run(cwd, ["eslint", "."]);
    run(cwd, ["tsc", "--noEmit"]);
  } else {
    const args = ["vitest", "run"];
    if (workspace === "apps/qa") args.push("--exclude", "src/flow-ci.test.ts");
    run(cwd, args);
    const scripts = await readdir(path.join(cwd, "scripts")).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const tests = scripts.filter((name) => name.endsWith(".test.mjs"));
    if (tests.length) run(cwd, ["node", "--test", ...tests.map((name) => `scripts/${name}`)]);
  }
}
