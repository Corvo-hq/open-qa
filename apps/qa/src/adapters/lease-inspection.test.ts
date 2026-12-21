import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { localLeaseKeys, readLocalLock } from "@corvo/qa-inspect/server";
import { FixedLeasePool } from "./fixed-lease-pool.ts";

// Studio's Resources page reads these locks; this keeps its reader on the pool's real layout.
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("exposes a held local lease to the read-only inspector, by name and by value", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-lease-inspect-"));
  roots.push(root);
  const account = { email: "a@example.test", password: "fake-secret-value" };
  const member = { email: "m@example.test", password: "fake-member-secret" };
  await writeFile(
    join(root, ".env.local"),
    `QA_RESOURCES='${JSON.stringify({ account })}'\nQA_RESOURCE_POOLS='${JSON.stringify({ "app-user": { member } })}'\n`,
    { mode: 0o600 }
  );
  const lockRoot = join(root, "locks");
  const pool = new FixedLeasePool(root, lockRoot);
  const before = Date.now();
  const lease = await pool.acquire({
    runId: "run-7",
    actor: "alice",
    resources: ["account"],
    requests: [{ actor: "bob", kind: "app-user", count: 1 }],
    ttlMs: 60_000,
  });
  for (const [resource, value] of [
    ["account", account],
    ["member", member],
  ] as const) {
    const keys = localLeaseKeys(resource, value);
    for (const key of [keys.name, keys.value]) {
      const lock = await readLocalLock(lockRoot, key);
      expect(lock.state).toBe("held");
      if (lock.state !== "held") continue;
      expect(lock.holder).toMatchObject({
        leaseId: lease.id,
        runId: "run-7",
        resource,
        pid: process.pid,
        hostname: hostname(),
      });
      expect(lock.holder.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
      expect(JSON.stringify(lock)).not.toContain("fake-");
    }
  }
  await pool.release(lease);
  const keys = localLeaseKeys("account", account);
  expect(await readLocalLock(lockRoot, keys.name)).toEqual({ state: "free" });
  expect(await readLocalLock(lockRoot, keys.value)).toEqual({ state: "free" });
});
