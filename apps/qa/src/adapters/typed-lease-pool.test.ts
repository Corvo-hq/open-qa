import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { FixedLeasePool } from "./fixed-lease-pool";
import { leaseTransaction } from "./lease-transaction";
import { typedLeasePoolContract } from "@corvo/qa-engine/testing";

vi.mock("node:child_process", { spy: true });

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-typed-leases-"));
  roots.push(root);
  await writeFile(
    join(root, ".env.local"),
    `QA_RESOURCE_POOLS='${JSON.stringify({
      "app-user": {
        "qa-3": { email: "fake@example.test" },
        "qa-4": { email: "other@example.test" },
      },
      "telegram-user": { "tg-1": { token: "fake-secret-1" }, "tg-2": { token: "fake-secret-2" } },
      "telegram-group": { "group-1": { chatId: "fake-group" } },
    })}'\n`,
    { mode: 0o600 }
  );
  const lockRoot = join(root, "locks");
  return { root, lockRoot, pool: new FixedLeasePool(root, lockRoot) };
}
const spec = {
  runId: "run-1",
  actor: "alice",
  resources: [],
  requests: [{ actor: "alice", kind: "telegram-group" }],
  timeoutMs: 1000,
};
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("rejects resource IDs reused across kinds before creating locks", async () => {
  const { root, lockRoot, pool } = await fixture();
  await writeFile(
    join(root, ".env.local"),
    `QA_RESOURCE_POOLS='${JSON.stringify({
      "app-user": { shared: { email: "fake@example.test" } },
      "telegram-user": { shared: { token: "private-test-token" } },
    })}'\n`
  );
  const pending = pool.acquire({
    ...spec,
    requests: ["app-user", "telegram-user"].map((kind) => ({ actor: "alice", kind })),
    timeoutMs: 30,
  });
  await expect(pending).rejects.toThrow("resourceId must be unique across kinds");
  await expect(pending).rejects.not.toThrow("private-test-token");
  await expect(readdir(lockRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

it("recovers empty lock directories left by interrupted initialization", async () => {
  const { lockRoot, pool } = await fixture();
  const lease = await pool.acquire(spec);
  const directories = await readdir(join(lockRoot, "leases"));
  await pool.release(lease);
  for (const directory of directories) await mkdir(join(lockRoot, "leases", directory));
  const recovered = await pool.acquire(spec);
  expect(recovered.allocations?.[0]?.resource).toBe("group-1");
  await pool.release(recovered);
  expect(await readdir(join(lockRoot, "leases"))).toEqual([]);
});

it("preserves nonempty lock directories without valid expiry metadata", async () => {
  const { lockRoot, pool } = await fixture();
  const lease = await pool.acquire(spec);
  const [directory] = await readdir(join(lockRoot, "leases"));
  await pool.release(lease);
  const path = join(lockRoot, "leases", directory!);
  await mkdir(path);
  const file = join(path, ".tmp-interrupted-owner");
  await writeFile(file, "incomplete metadata");
  await expect(pool.acquire({ ...spec, timeoutMs: 30 })).rejects.toThrow("lease-timeout");
  expect(await readFile(file, "utf8")).toBe("incomplete metadata");
});

it("backs off transaction polling while respecting the acquisition deadline", async () => {
  const { pool } = await fixture();
  const first = await pool.acquire(spec);
  const spawning = vi.mocked(spawn);
  spawning.mockClear();
  try {
    await expect(pool.acquire({ ...spec, timeoutMs: 600 })).rejects.toThrow("lease-timeout");
    const attempts = spawning.mock.calls.filter(([command]) => command === "flock").length;
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(attempts).toBeLessThanOrEqual(5);
  } finally {
    await pool.release(first);
  }
});

it("passes the reusable typed pool contract", async () => {
  const { pool } = await fixture();
  await typedLeasePoolContract(pool, spec);
});

it("waits for the shared group to be returned before granting another run", async () => {
  const { root, lockRoot, pool } = await fixture();
  const first = await pool.acquire(spec);
  let granted = false;
  const pending = new FixedLeasePool(root, lockRoot)
    .acquire({ ...spec, runId: "run-2" })
    .then((lease) => {
      granted = true;
      return lease;
    });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(granted).toBe(false);
  await pool.release(first);
  const second = await pending;
  expect(second.allocations).toMatchObject([
    { actor: "alice", kind: "telegram-group", resource: "group-1" },
  ]);
  await pool.release(second);
});

it("allocates every actor and flow resource together without holding partial sets while waiting", async () => {
  const { root, lockRoot, pool } = await fixture();
  const first = await pool.acquire(spec);
  const other = new FixedLeasePool(root, lockRoot);
  const requests = ["alice", "bob"].flatMap((actor) =>
    ["app-user", "telegram-user"].map((kind) => ({ actor, kind }))
  );
  const controller = new AbortController();
  const waiting = other.acquire(
    { ...spec, requests: [...requests, { actor: "$flow", kind: "telegram-group" }] },
    controller.signal
  );
  const stopped = expect(waiting).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const disjoint = await pool.acquire({ ...spec, requests });
  expect(disjoint.allocations).toHaveLength(4);
  expect(new Set(disjoint.allocations?.map((a) => a.resource)).size).toBe(4);
  controller.abort();
  await stopped;
  await pool.release(disjoint);
  await pool.release(first);
});

it("expires leases, protects the new owner from stale release and keeps secrets out of locks", async () => {
  const { lockRoot, pool } = await fixture();
  const first = await pool.acquire({ ...spec, ttlMs: 60 });
  const second = await pool.acquire({ ...spec, runId: "run-2" });
  expect(second.expiresAt).toBeGreaterThan(first.expiresAt!);
  await pool.release(first);
  await expect(pool.acquire({ ...spec, timeoutMs: 50 })).rejects.toThrow("lease-timeout");
  for (const directory of await readdir(join(lockRoot, "leases")))
    for (const owner of await readdir(join(lockRoot, "leases", directory)))
      expect(await readFile(join(lockRoot, "leases", directory, owner), "utf8")).not.toContain(
        "fake-group"
      );
  await pool.release(second);
});

it("fails impossible or invalid requests and explains old configuration without leaking values", async () => {
  const { root, pool } = await fixture();
  await expect(
    pool.acquire({ ...spec, requests: [{ actor: "alice", kind: "missing" }] })
  ).rejects.toThrow("not configured");
  await expect(
    pool.acquire({ ...spec, requests: [{ actor: "alice", kind: "telegram-group", count: 2 }] })
  ).rejects.toThrow("capacity");
  await writeFile(join(root, ".env.local"), 'QA_RESOURCES=\'{"old":{"token":"fake-secret"}}\'');
  await expect(pool.acquire(spec)).rejects.toThrow("QA_RESOURCE_POOLS");
  await expect(pool.acquire(spec)).rejects.not.toThrow("fake-secret");
});

it("includes transaction contention in the acquisition deadline and honors cancellation", async () => {
  const { pool, lockRoot } = await fixture();
  let unlock!: () => void;
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const held = leaseTransaction(lockRoot, () => {
    ready();
    return new Promise<void>((resolve) => {
      unlock = resolve;
    });
  });
  await started;
  try {
    await expect(pool.acquire({ ...spec, timeoutMs: 30 })).rejects.toThrow("lease-timeout");
    const controller = new AbortController();
    const pending = pool.acquire(spec, controller.signal);
    const stopped = expect(pending).rejects.toThrow();
    controller.abort();
    await stopped;
  } finally {
    unlock();
    await held;
  }
  await pool.release(await pool.acquire(spec));
});

it("shares typed exclusion with another process and reclaims a dead holder after expiry", async () => {
  const { root, lockRoot, pool } = await fixture();
  const source = `import { FixedLeasePool } from ${JSON.stringify(new URL("./fixed-lease-pool.ts", import.meta.url).href)};
    await new FixedLeasePool(process.argv[1], process.argv[2]).acquire(${JSON.stringify({ ...spec, ttlMs: 1000 })});
    console.log("ready"); setInterval(() => {}, 1000);`;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", source, root, lockRoot],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  const closed = once(child, "close");
  try {
    await Promise.race([
      once(child.stdout, "data"),
      closed.then(() => {
        throw new Error("Lease holder exited before readiness");
      }),
    ]);
    await expect(pool.acquire({ ...spec, timeoutMs: 30 })).rejects.toThrow("lease-timeout");
    child.kill("SIGKILL");
    await closed;
    const next = await pool.acquire({ ...spec, runId: "surviving-run", timeoutMs: 3000 });
    expect(next.allocations?.[0]?.resource).toBe("group-1");
    await pool.release(next);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}, 15_000);

it("grants a competing process only after the previous run returns the shared group", async () => {
  const { root, lockRoot, pool } = await fixture();
  const first = await pool.acquire(spec);
  const source = `import { FixedLeasePool } from ${JSON.stringify(new URL("./fixed-lease-pool.ts", import.meta.url).href)};
    const pool = new FixedLeasePool(process.argv[1], process.argv[2]);
    console.log("ready");
    const lease = await pool.acquire(${JSON.stringify({ ...spec, runId: "other-process", timeoutMs: 3000 })});
    console.log("granted"); await pool.release(lease);`;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", source, root, lockRoot],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let output = "",
    errors = "";
  child.stdout.on("data", (data) => {
    output += String(data);
  });
  child.stderr.on("data", (data) => {
    errors += String(data);
  });
  const closed = once(child, "close");
  try {
    await Promise.race([
      once(child.stdout, "data"),
      closed.then(() => {
        throw new Error("Waiting process exited before readiness");
      }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(output.trim()).toBe("ready");
    await pool.release(first);
    expect((await closed)[0]).toBe(0);
    expect(output.trim()).toBe("ready\ngranted");
    expect(errors).toBe("");
  } finally {
    child.kill("SIGKILL");
    await closed;
    await pool.release(first);
  }
}, 15_000);
