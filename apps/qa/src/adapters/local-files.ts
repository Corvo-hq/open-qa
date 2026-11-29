import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";

const lockOwnerSchema = z.object({
  pid: z.number().int().positive(),
  hostname: z.string(),
  startedAt: z.number().finite().nonnegative(),
  runId: z.string(),
  resource: z.string().optional(),
});

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function runDirectory(qaRoot: string, runId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId))
    throw new Error("Invalid run ID: use 1-128 letters, digits, underscores or hyphens");
  return join(resolve(qaRoot), "runs", runId);
}

export function lockName(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export async function ensureDirectory(directory: string): Promise<void> {
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      await ensureDirectory(dirname(directory));
      return ensureDirectory(directory);
    }
    if (!hasCode(error, "EEXIST")) throw error;
  }
  await assertDirectory(directory);
}

export async function assertDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (stat.isSymbolicLink()) throw new Error("Local QA paths must not contain symbolic links");
  if (!stat.isDirectory()) throw new Error("Expected a local QA directory");
}

export async function assertRegularFile(file: string): Promise<void> {
  const stat = await lstat(file);
  if (stat.isSymbolicLink()) throw new Error("Local QA paths must not contain symbolic links");
  if (!stat.isFile()) throw new Error("Expected a regular local QA file");
}

export async function atomicWrite(file: string, data: string | Uint8Array): Promise<void> {
  const temporary = join(dirname(file), `.tmp-${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    await rename(temporary, file);
  } finally {
    await handle.close();
    await unlink(temporary).catch((error) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
  }
}

export async function acquireLock(
  directory: string,
  owner: string,
  context: { runId: string; resource?: string; expiresAt?: number }
): Promise<boolean> {
  await ensureDirectory(dirname(directory));
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (hasCode(error, "EEXIST")) return false;
    throw error;
  }
  try {
    await atomicWrite(
      join(directory, owner),
      JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        startedAt: Date.now(),
        ...context,
      }) + "\n"
    );
    return true;
  } catch (error) {
    await rmdir(directory);
    throw error;
  }
}

export async function lockConflict(directory: string): Promise<string> {
  let holder = "owner unavailable (interrupted initialization or invalid metadata)";
  try {
    for (const entry of await readdir(directory)) {
      if (!/^[a-f0-9-]{36}$/.test(entry)) continue;
      const parsed = lockOwnerSchema.safeParse(
        JSON.parse(await readFile(join(directory, entry), "utf8"))
      );
      if (parsed.success) {
        const value = parsed.data;
        holder = `run ${JSON.stringify(value.runId)}, pid ${value.pid}, host ${JSON.stringify(value.hostname)}, started at ${value.startedAt}`;
        break;
      }
    }
  } catch (error) {
    if (!hasCode(error, "ENOENT") && !(error instanceof SyntaxError)) throw error;
  }
  return `Lock ${directory}; ${holder}. Verify the holder has stopped and remove only this lock directory before retrying`;
}

export async function releaseLock(directory: string, owner: string): Promise<void> {
  // An owner-specific file makes duplicate releases harmless even after another owner acquires.
  try {
    await unlink(join(directory, owner));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
  await rmdir(directory);
}

export async function withRunLock<T>(
  qaRoot: string,
  runId: string,
  operation: () => Promise<T>
): Promise<T> {
  qaRoot = resolve(qaRoot);
  runDirectory(qaRoot, runId);
  await ensureDirectory(qaRoot);
  await ensureDirectory(join(qaRoot, "locks"));
  await ensureDirectory(join(qaRoot, "locks", "runs"));
  const directory = join(qaRoot, "locks", "runs", lockName(runId));
  const owner = randomUUID();
  const deadline = Date.now() + 5000;
  while (!(await acquireLock(directory, owner, { runId }))) {
    if (Date.now() >= deadline) throw new Error(`Run is locked. ${await lockConflict(directory)}`);
    await setTimeout(10);
  }
  try {
    return await operation();
  } finally {
    await releaseLock(directory, owner);
  }
}

export const noFollowRead = constants.O_RDONLY | constants.O_NOFOLLOW;
export const noFollowWrite = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW;
