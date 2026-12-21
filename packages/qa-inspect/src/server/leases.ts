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
/** Reads one lock directory without following links; a missing directory is a free lock. */
export async function readLocalLock(lockRoot: string, key: string): Promise<LocalLock> {
  if (!/^(name|value)-[a-f0-9]{64}$/.test(key)) throw new Error("Invalid local lease key");
  const directory = join(lockRoot, "leases", key);
  let entries: string[];
  try {
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { state: "unreadable" };
    entries = await readdir(directory);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { state: "free" };
    return { state: "unreadable" };
  }
  const owners = entries.filter((entry) => OWNER.test(entry));
  // An empty directory is an interrupted acquisition: the next acquire removes it.
  const empty: LocalLeaseHolder = {
    leaseId: null,
    runId: null,
    resource: null,
    startedAt: null,
    expiresAt: null,
    pid: null,
    hostname: null,
  };
  if (owners.length !== 1) return { state: "held", holder: empty };
  const owner = owners[0]!;
  try {
    const file = await open(join(directory, owner), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 4096)
        return { state: "held", holder: { ...empty, leaseId: owner } };
      const parsed = ownerSchema.safeParse(JSON.parse(await file.readFile("utf8")));
      const value = parsed.success ? parsed.data : {};
      return {
        state: "held",
        holder: {
          leaseId: owner,
          runId: value.runId ?? null,
          resource: value.resource ?? null,
          startedAt: value.startedAt ?? null,
          expiresAt: value.expiresAt ?? null,
          pid: value.pid ?? null,
          hostname: value.hostname ?? null,
        },
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { state: "free" };
    return { state: "held", holder: { ...empty, leaseId: owner } };
  }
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
