import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const maxAgeMs = 24 * 60 * 60_000;

export async function createProgramScratch(
  root = join(homedir(), ".cache", "open-qa")
): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await lstat(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid!())
    throw new Error("Program scratch root must be an owned directory");
  await chmod(root, 0o700);
  for (const entry of await readdir(root)) {
    const match = /^program-(\d+)-[A-Za-z0-9]+$/.exec(entry);
    if (!match) continue;
    const path = join(root, entry);
    try {
      const stat = await lstat(path);
      if (stat.mtimeMs > Date.now() - maxAgeMs || stat.uid !== process.getuid!()) continue;
      try {
        process.kill(Number(match[1]), 0);
        continue;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) continue;
      }
      await removeProgramScratch(path);
    } catch {
      console.warn("Program stale scratch cleanup failed");
    }
  }
  return mkdtemp(join(root, `program-${process.pid}-`));
}

export async function removeProgramScratch(path: string): Promise<void> {
  try {
    await restoreDirectories(path);
    await rm(path, { recursive: true, force: true });
  } catch {
    // Cleanup is secondary to the flow's result; the next startup can retry it.
    console.warn("Program scratch cleanup failed");
  }
}

async function restoreDirectories(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory()) return;
  // lstat avoids following links left in an abandoned scratch directory.
  await chmod(path, 0o700);
  for (const entry of await readdir(path)) await restoreDirectories(join(path, entry));
}
