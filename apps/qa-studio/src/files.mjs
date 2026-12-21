import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

export async function assertDirectory(root, relative = "") {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes(".."))
    throw new Error("Resource is not accessible");
  let current = path.resolve(root);
  for (const part of ["", ...relative.split(path.sep).filter(Boolean)]) {
    current = path.join(current, part);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error("Studio does not follow linked directories");
  }
  return current;
}
/**
 * `check` sees the stat of the opened file, so what it approves is what gets read.
 * @param {string} root
 * @param {string} relative
 * @param {number} [limit]
 * @param {(stat: import("node:fs").Stats) => void} [check]
 */
export async function readSafeFile(root, relative, limit = 65536, check) {
  if (
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/).some((p) => !p || p === "." || p === "..")
  )
    throw new Error("Resource is not accessible");
  await assertDirectory(root);
  const file = path.join(root, relative);
  await assertDirectory(root, path.dirname(relative));
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ELOOP") throw new Error("Studio does not follow linked files");
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("Resource is not accessible");
    check?.(stat);
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error("Resource is too large");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}
export async function readProject(qaRoot, resolveRoot = true) {
  // Only the selected root is a trust boundary; subsequent reads keep that canonical path.
  const root = await assertDirectory(resolveRoot ? await realpath(qaRoot) : qaRoot);
  const parsed = parse(await readSafeFile(root, "config.yaml"), { maxAliasCount: 0 });
  if (
    !parsed ||
    typeof parsed !== "object" ||
    typeof parsed.projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(parsed.projectId)
  )
    throw new Error("Set a persistent projectId in .qa/config.yaml before opening Studio");
  let timeZone = parsed.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  let timeZoneFallback = false;
  try {
    if (typeof timeZone !== "string" || !timeZone) throw new Error();
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch {
    timeZone = "UTC";
    timeZoneFallback = true;
  }
  return { qaRoot: root, projectId: parsed.projectId, timeZone, timeZoneFallback };
}
