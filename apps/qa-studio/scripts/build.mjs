import { spawn } from "node:child_process";
import { cp, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint, protocol } from "./manifest.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const started = performance.now();
const { buildReplay } = await import("./replay-runtime.mjs");
await buildReplay(root);
const child = spawn(
  process.execPath,
  [fileURLToPath(import.meta.resolve("next/dist/bin/next")), "build"],
  { cwd: root, stdio: "inherit" }
);
const code = await new Promise((resolve) => child.once("exit", resolve));
if (code !== 0) process.exit(1);
await cp(
  path.join(root, ".next/static"),
  path.join(root, ".next/standalone/apps/qa-studio/.next/static"),
  { recursive: true }
);
await cp(path.join(root, "public"), path.join(root, ".next/standalone/apps/qa-studio/public"), {
  recursive: true,
});
await writeFile(
  path.join(root, ".next/studio-manifest.json"),
  JSON.stringify({
    protocol,
    fingerprint: await fingerprint(root),
    builtAt: new Date().toISOString(),
    buildMs: Math.round(performance.now() - started),
    node: process.version,
  })
);
