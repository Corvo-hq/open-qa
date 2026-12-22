import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDirectory, noFollowWrite } from "./local-files";

// Hard attempts isolate flock alongside their model child processes.
export const leaseChildEnvironment = new AsyncLocalStorage<NodeJS.ProcessEnv>();

export async function leaseTransaction<T>(
  root: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
  deadline?: number
): Promise<T> {
  signal?.throwIfAborted();
  await ensureDirectory(root);
  const file = await open(join(root, "lease-transaction.lock"), noFollowWrite, 0o600);
  try {
    // flock and this process share the open file description. Closing our descriptor
    // releases the kernel lock even if the conductor dies during a transaction.
    await lockFile(
      file,
      deadline === undefined ? undefined : Math.max(0, deadline - Date.now()) / 1000,
      signal
    );
    signal?.throwIfAborted();
    return await operation();
  } finally {
    await file.close();
  }
}

export async function probeLeaseLock(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "qa-lease-lock-check-"));
  try {
    const file = await open(join(root, "probe.lock"), noFollowWrite, 0o600);
    try {
      await lockFile(file, 0.001, AbortSignal.timeout(5000));
    } finally {
      await file.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function lockFile(file: FileHandle, waitSeconds?: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(
      "flock",
      ["-x", "-E", "75", ...(waitSeconds === undefined ? [] : ["-w", String(waitSeconds)]), "3"],
      {
        stdio: ["ignore", "ignore", "ignore", file.fd],
        signal,
        env: leaseChildEnvironment.getStore(),
      }
    );
    child.once("error", () =>
      reject(
        signal?.aborted ? signal.reason : new Error("Lease locking requires the flock utility")
      )
    );
    child.once("close", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              code === 75
                ? "lease-timeout: QA lease transaction deadline exceeded"
                : "Could not acquire lease transaction lock"
            )
          )
    );
  });
}
