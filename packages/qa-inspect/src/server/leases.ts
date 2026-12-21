import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hasCode } from "./files";

/**
 * Read-only view of the local lease locks that `FixedLeasePool` writes under
 * `~/.open-qa/locks/leases`. Each exclusive resource is locked twice: by its name and by
 * its canonical value, so one account shared under two names (or by two projects on this
 * machine) is still leased once. The directory names are hashes; only the owner file
 * inside says which run holds the lock. Values are hashed here and never returned.
 */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function lockName(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
export function localLeaseKeys(resource: string, value: Json) {
  return { name: "name-" + lockName(resource), value: "value-" + lockName(canonical(value)) };
}

const ownerSchema = z.object({
  pid: z.number().int().positive().optional().catch(undefined),
  hostname: z.string().max(255).optional().catch(undefined),
  startedAt: z.number().finite().nonnegative().optional().catch(undefined),
  runId: z.string().max(256).optional().catch(undefined),
  resource: z.string().max(1024).optional().catch(undefined),
  expiresAt: z.number().finite().nonnegative().optional().catch(undefined),
});
export type LocalLeaseHolder = {
  leaseId: string | null;
  runId: string | null;
  resource: string | null;
  startedAt: number | null;
  expiresAt: number | null;
  pid: number | null;
  hostname: string | null;
};
export type LocalLock =
  | { state: "free" }
  | { state: "held"; holder: LocalLeaseHolder }
  | { state: "unreadable" };

const OWNER = /^[a-f0-9-]{36}$/;
const OWNER_BYTES = 4096;
const NO_HOLDER: LocalLeaseHolder = {
  leaseId: null,
  runId: null,
  resource: null,
  startedAt: null,
  expiresAt: null,
  pid: null,
  hostname: null,
};
// lockRoot is the trust boundary: it and every directory below it must be real directories.
// Each path is spelled out: Next.js bundles the whole project when it cannot see the subfolder.
async function assertLockDirectories(lockRoot: string, key: string): Promise<void> {
  for (const directory of [lockRoot, join(lockRoot, "leases"), join(lockRoot, "leases", key)])
    if (!(await lstat(directory)).isDirectory()) throw new Error("Unsafe lease lock directory");
}
async function readOwner(file: string): Promise<z.infer<typeof ownerSchema> | null> {
  // A FIFO or device in place of the owner file must neither block the read nor be read.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(OWNER_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > OWNER_BYTES) return null;
    const value: unknown = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    return ownerSchema.safeParse(value).data ?? null;
  } finally {
    await handle.close();
  }
}
/** Reads one lock without following links; a missing directory is a free lock. */
export async function readLocalLock(lockRoot: string, key: string): Promise<LocalLock> {
  if (!/^(name|value)-[a-f0-9]{64}$/.test(key)) throw new Error("Invalid local lease key");
  const directory = join(lockRoot, "leases", key);
  let entries: string[];
  try {
    await assertLockDirectories(lockRoot, key);
    entries = await readdir(directory);
  } catch (error) {
    return { state: hasCode(error, "ENOENT") ? "free" : "unreadable" };
  }
  const owners = entries.filter((entry) => OWNER.test(entry));
  // An empty directory is an interrupted acquisition: the next acquire removes it.
  if (owners.length !== 1) return { state: "held", holder: NO_HOLDER };
  const leaseId = owners[0]!;
  let owner: z.infer<typeof ownerSchema> | null;
  try {
    owner = await readOwner(join(directory, leaseId));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { state: "free" };
    owner = null;
  }
  return {
    state: "held",
    holder: {
      leaseId,
      runId: owner?.runId ?? null,
      resource: owner?.resource ?? null,
      startedAt: owner?.startedAt ?? null,
      expiresAt: owner?.expiresAt ?? null,
      pid: owner?.pid ?? null,
      hostname: owner?.hostname ?? null,
    },
  };
}

/**
 * Whether the process that wrote a lock still exists. Only a holder on this host can be
 * checked; a reused PID reads as running, so "exited" is the only definite answer.
 */
export function holderProcess(
  holder: Pick<LocalLeaseHolder, "pid" | "hostname">,
  probe: { host?: string; alive?: (pid: number) => boolean } = {}
): "running" | "exited" | "other-host" | "unknown" {
  if (holder.pid === null || holder.hostname === null) return "unknown";
  if (holder.hostname !== (probe.host ?? hostname())) return "other-host";
  const alive =
    probe.alive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return !hasCode(error, "ESRCH");
      }
    });
  return alive(holder.pid) ? "running" : "exited";
}
