import { hydrateRuntimeKeys } from "./runtime-keys.mjs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
const execute = promisify(execFile);
export async function unpack(appRoot) {
  const cache = path.join(homedir(), ".cache/open-qa/studio");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(path.join(cache, "runtime-"));
  const cleanup = () => rm(root, { recursive: true, force: true });
  try {
    await execute("tar", ["-xzf", path.join(appRoot, "runtime/standalone.tar.gz"), "-C", root]);
    await hydrateRuntimeKeys(root);
    return { server: path.join(root, "apps/qa-studio/server.js"), cleanup };
  } catch {
    await cleanup();
    throw new Error("Could not unpack Studio. Install tar and check the local cache directory.");
  }
}
