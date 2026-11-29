import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { leasePoolContract } from "@corvo/qa-engine/testing";
import { FixedLeasePool } from "./fixed-lease-pool.ts";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-leases-"));
  roots.push(root);
  await writeFile(
    join(root, ".env.local"),
    'QA_RESOURCES=\'{"account":{"token":"fake-secret"},"a-workspace":"fake-workspace"}\'\n',
    { mode: 0o600 }
  );
  const lockRoot = join(root, "shared-locks");
  return { root, lockRoot, pool: new FixedLeasePool(root, lockRoot) };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const spec = { runId: "r1", actor: "alice", resources: ["account"] };

it("passes the shared LeasePool contract", async () => {
  const { pool } = await fixture();
  await leasePoolContract(pool, spec);
});

it("allows runs without resources to proceed without local credentials", async () => {
  const { root, pool } = await fixture();
  await rm(join(root, ".env.local"));
  const lease = await pool.acquire({ ...spec, resources: [] });
  expect(lease.resources).toEqual({});
  await pool.release(lease);
});

it("grants only one simultaneous request across independent pools", async () => {
  const { root, lockRoot, pool } = await fixture();
  const results = await Promise.allSettled([
    pool.acquire(spec),
    new FixedLeasePool(root, lockRoot).acquire(spec),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  for (const result of results) {
    if (result.status === "fulfilled") await pool.release(result.value);
  }
});

it("excludes competing processes and never writes secrets into lock files", async () => {
  const { root, lockRoot, pool } = await fixture();
  const lease = await pool.acquire(spec);
  const source = `import { FixedLeasePool } from ${JSON.stringify(new URL("./fixed-lease-pool.ts", import.meta.url).href)};
    const pool = new FixedLeasePool(process.argv[1], process.argv[2]);
    try { await pool.acquire({ runId: "other", actor: "bob", resources: ["account"] }); process.exitCode = 1; }
    catch (error) { if (!error.message.includes("already leased")) throw error; console.log("lease conflict"); }`;
  const result = await promisify(execFile)(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "-e",
    source,
    root,
    lockRoot,
  ]);
  expect(result.stdout.trim()).toBe("lease conflict");
  expect(result.stderr).toBe("");
  for (const directory of await readdir(join(lockRoot, "leases"))) {
    for (const name of await readdir(join(lockRoot, "leases", directory))) {
      expect(await readFile(join(lockRoot, "leases", directory, name), "utf8")).not.toContain(
        "fake-secret"
      );
    }
  }
  await pool.release(lease);
});

it("allows disjoint resources, rolls back partial acquisition and protects new owners from stale releases", async () => {
  const { root, lockRoot, pool } = await fixture();
  const other = new FixedLeasePool(root, lockRoot);
  const lease = await pool.acquire(spec);
  await expect(
    other.acquire({ ...spec, runId: "r2", resources: ["a-workspace", "account"] })
  ).rejects.toThrow("already leased");
  const workspace = await other.acquire({ ...spec, runId: "r2", resources: ["a-workspace"] });
  await other.release(workspace);
  await Promise.all([pool.release(lease), pool.release(lease)]);
  const next = await other.acquire({ ...spec, runId: "r2" });
  await pool.release(lease);
  await expect(pool.acquire(spec)).rejects.toThrow("already leased");
  await other.release(next);
});

it("honors cancellation, rejects missing resources and sanitizes configuration errors", async () => {
  const { root, pool } = await fixture();
  await expect(pool.acquire(spec, AbortSignal.abort())).rejects.toThrow();
  await expect(pool.acquire({ ...spec, resources: ["missing"] })).rejects.toThrow("not configured");
  await writeFile(join(root, ".env.local"), "QA_RESOURCES='fake-secret{'");
  await expect(pool.acquire(spec)).rejects.toThrow("Invalid QA_RESOURCES");
  try {
    await pool.acquire(spec);
  } catch (error) {
    expect(String(error)).not.toContain("fake-secret");
  }
});

it("excludes identical accounts across roots and resource aliases", async () => {
  const { root, lockRoot, pool } = await fixture();
  const secondRoot = join(root, "other-qa");
  await mkdir(secondRoot);
  await writeFile(
    join(secondRoot, ".env.local"),
    'QA_RESOURCES=\'{"account":{"token":"fake-secret"},"alias":{"token":"fake-secret"}}\'\n',
    { mode: 0o600 }
  );
  const other = new FixedLeasePool(secondRoot, lockRoot);
  const lease = await pool.acquire(spec);
  await expect(other.acquire(spec)).rejects.toThrow("already leased");
  await expect(other.acquire({ ...spec, resources: ["alias"] })).rejects.toThrow("already leased");
  await pool.release(lease);
  await other.release(await other.acquire({ ...spec, resources: ["alias"] }));
});

it("reports the lock path and holder for targeted recovery without secrets", async () => {
  const { lockRoot, pool } = await fixture();
  const lease = await pool.acquire(spec);
  await expect(pool.acquire({ ...spec, runId: "other" })).rejects.toThrow(lockRoot);
  await expect(pool.acquire(spec)).rejects.toThrow("r1");
  await expect(pool.acquire(spec)).rejects.toThrow(String(process.pid));
  for (const key of await readdir(join(lockRoot, "leases"))) {
    const owner = JSON.parse(await readFile(join(lockRoot, "leases", key, lease.id), "utf8"));
    expect(owner).toMatchObject({ pid: process.pid, runId: "r1", resource: "account" });
    expect(owner.hostname).toBeTruthy();
    expect(owner.startedAt).toBeTypeOf("number");
  }
  await pool.release(lease);
});

it("shares typed resource locks across configuration roots", async () => {
  const { root, lockRoot } = await fixture();
  const otherRoot = join(root, "other-qa");
  await mkdir(otherRoot);
  const config = `QA_RESOURCE_POOLS='${JSON.stringify({ "app-user": { account: { email: "qa@example.test" } } })}'`;
  await writeFile(join(root, ".env.local"), config, { mode: 0o600 });
  await writeFile(join(otherRoot, ".env.local"), config, { mode: 0o600 });
  const firstPool = new FixedLeasePool(root, lockRoot);
  const secondPool = new FixedLeasePool(otherRoot, lockRoot);
  const request = {
    timeoutMs: 0,
    runId: "r1",
    actor: "alice",
    resources: [],
    requests: [{ actor: "alice", kind: "app-user" }],
  };
  const first = await firstPool.acquire(request);
  expect(first.allocations?.[0]?.kind).toBe("app-user");
  await expect(
    secondPool.acquire({
      ...request,
      runId: "r2",
      requests: [{ actor: "alice", kind: "app-user" }],
    })
  ).rejects.toThrow("lease-timeout");
  await firstPool.release(first);
  const second = await secondPool.acquire({ ...request, runId: "r2" });
  expect(second.allocations?.[0]?.resource).toBe("account");
  await secondPool.release(second);
});
