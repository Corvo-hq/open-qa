import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { localLeaseKeys } from "@corvo/qa-inspect/server";
import { ResourcesAdapter } from "./resources-adapter";
import type { DbLeaseSnapshot } from "./resources-db";
import type { ResourceRow, Resources } from "./resources-types";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const context = { principal: "local-owner", projectId: "demo" } as const;
const PASSWORD = "SENTINEL-password-0001";
const TOKEN = "SENTINEL-token-0002";
const OTP = "SENTINEL-otp-seed-0003";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function project(env?: string, config = "projectId: demo\ntimeZone: Asia/Taipei\n") {
  const root = await mkdtemp(join(tmpdir(), "studio-resources-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), config);
  if (env !== undefined) await writeFile(join(root, ".env.local"), env, { mode: 0o600 });
  return { root, lockRoot: join(root, "locks") };
}
const resources = {
  QA_RESOURCES: { "shared-inbox": { address: "inbox@example.test", password: PASSWORD } },
  QA_RESOURCE_POOLS: {
    "app-user": {
      alice: { email: "alice@example.test", password: PASSWORD, otpSecret: OTP },
      bob: { email: "bob@example.test", token: TOKEN },
      carol: { email: "carol@example.test", password: "carol-password-1" },
      dave: { email: "dave@example.test", password: "dave-password-1" },
      erin: { email: "erin@example.test", password: "erin-password-1" },
    },
  },
};
const envText = Object.entries(resources)
  .map(([key, value]) => `${key}='${JSON.stringify(value)}'`)
  .join("\n");

async function lock(
  lockRoot: string,
  key: string,
  owner: Record<string, unknown> | null,
  id = "0f4c1b5e-8a7d-4f8e-9a51-6b0f00000001"
) {
  const directory = join(lockRoot, "leases", key);
  await mkdir(directory, { recursive: true });
  if (owner) await writeFile(join(directory, id), JSON.stringify(owner));
}
async function run(
  root: string,
  id: string,
  options: {
    startedAt: number;
    flow?: string;
    verdict?: string;
    leases?: { actor: string; kind: string; resource: string }[];
    phase?: string;
    usage?: Record<string, unknown>;
    errorReason?: string;
  }
) {
  const directory = join(root, "runs", id);
  await mkdir(directory, { recursive: true });
  const events: Record<string, unknown>[] = [
    { seq: 1, t: 0, kind: "run_phase", phase: "leasing", by: "conductor" },
  ];
  if (options.leases)
    events.push({
      seq: 2,
      t: 50,
      kind: "lease_acquired",
      leaseId: "lease-" + id,
      resources: options.leases,
      by: "conductor",
    });
  if (options.phase)
    events.push({ seq: 3, t: 60, kind: "run_phase", phase: options.phase, by: "conductor" });
  events.forEach((event, index) => (event.seq = index + 1));
  const data = events.map((event) => JSON.stringify(event) + "\n").join("");
  await writeFile(join(directory, "events.ndjson"), data);
  await writeFile(
    join(directory, "run.json"),
    JSON.stringify({
      run: { id, flow: options.flow ?? "checkout", startedAt: options.startedAt },
      eventIndex: {
        bytes: Buffer.byteLength(data),
        count: events.length,
        lastSeq: events.length,
        lastT: events.at(-1)!.t,
      },
      ...(options.verdict && {
        result: {
          verdict: options.verdict,
          finishedAt: options.startedAt + 1000,
          ...(options.usage && { usage: options.usage }),
          ...(options.errorReason && { errorReason: options.errorReason }),
        },
      }),
    })
  );
}
function row(data: Resources, source: "local" | "database", id: string): ResourceRow {
  const found = data.inventories
    .find((inventory) => inventory.source === source)
    ?.pools.flatMap((pool) => pool.resources)
    .find((item) => item.id === id);
  if (!found) throw new Error(`Missing ${id}`);
  return found;
}
async function read(root: string, lockRoot: string, options = {}) {
  const result = await new ResourcesAdapter(root, "demo", {
    lockRoot,
    now: () => NOW,
    probe: { host: "this-host", alive: (pid) => pid !== 404 },
    ...options,
  }).resources(context);
  if (result.kind !== "success") throw new Error("Expected resources");
  return result;
}

it("never returns resource values, even when an identifier repeats one", async () => {
  // A resource whose ID equals another resource's token must still be masked.
  const pools = {
    ...resources.QA_RESOURCE_POOLS,
    inbox: { [TOKEN]: { token: "unrelated-token-value" } },
  };
  const { root, lockRoot } = await project(
    `QA_RESOURCES='${JSON.stringify(resources.QA_RESOURCES)}'\nQA_RESOURCE_POOLS='${JSON.stringify(pools)}'\nQA_EXTRA=ignored\n`
  );
  const alice = localLeaseKeys("alice", resources.QA_RESOURCE_POOLS["app-user"].alice);
  await lock(lockRoot, alice.name, {
    pid: 1,
    hostname: "this-host",
    startedAt: NOW - 1000,
    runId: `run-${PASSWORD}`,
    resource: "alice",
    expiresAt: NOW + 60_000,
  });
  await run(root, "waiting-1", { startedAt: NOW - 5000, flow: `login with ${OTP}` });
  const result = await read(root, lockRoot);
  const text = JSON.stringify(result);
  for (const secret of [PASSWORD, TOKEN, OTP, "unrelated-token-value", "carol-password-1"])
    expect(text).not.toContain(secret);
  expect(text).toContain("[redacted]");
  expect(row(result.data, "local", "alice").holder).toMatchObject({
    runId: "run-[redacted]",
    inProject: false,
  });
  expect(result.data.waiting).toEqual([
    { runId: "waiting-1", flow: "login with [redacted]", startedAt: NOW - 5000 },
  ]);
});

it("decides lease states from the recorded locks and the reader's clock", async () => {
  const { root, lockRoot } = await project(envText);
  const pool = resources.QA_RESOURCE_POOLS["app-user"];
  const holder = (runId: string, extra: Record<string, unknown> = {}) => ({
    pid: 100,
    hostname: "this-host",
    startedAt: NOW - 10_000,
    runId,
    expiresAt: NOW + 3_600_000,
    ...extra,
  });
  await lock(
    lockRoot,
    localLeaseKeys("alice", pool.alice).name,
    holder("run-live", { resource: "alice" })
  );
  await lock(
    lockRoot,
    localLeaseKeys("bob", pool.bob).name,
    holder("run-old", { resource: "bob", expiresAt: NOW - 1 })
  );
  await lock(
    lockRoot,
    localLeaseKeys("carol", pool.carol).name,
    holder("run-crashed", { resource: "carol", pid: 404 })
  );
  await lock(lockRoot, localLeaseKeys("dave", pool.dave).name, null);
  // Another project on this machine leased Erin's account under its own name.
  await lock(
    lockRoot,
    localLeaseKeys("erin-elsewhere", pool.erin).value,
    holder("other-run", { resource: "erin-elsewhere", hostname: "ci-box" })
  );
  await run(root, "run-live", {
    startedAt: NOW - 20_000,
    leases: [{ actor: "buyer", kind: "app-user", resource: "alice" }],
    phase: "running",
  });
  const { data, completeness } = await read(root, lockRoot);
  expect(completeness).toBe("complete");
  expect(row(data, "local", "alice")).toMatchObject({
    state: "leased",
    holder: {
      runId: "run-live",
      inProject: true,
      actor: "buyer",
      expiresAt: NOW + 3_600_000,
      process: "running",
      heldAs: null,
    },
  });
  expect(row(data, "local", "bob").state).toBe("expired");
  expect(row(data, "local", "carol")).toMatchObject({
    state: "orphaned",
    holder: { process: "exited" },
  });
  expect(row(data, "local", "dave")).toMatchObject({ state: "unknown", holder: { runId: null } });
  expect(row(data, "local", "erin")).toMatchObject({
    state: "leased",
    holder: {
      runId: "other-run",
      inProject: false,
      heldAs: "erin-elsewhere",
      process: "other-host",
    },
  });
  expect(row(data, "local", "shared-inbox")).toMatchObject({ state: "available", holder: null });
  const local = data.inventories[0]!;
  expect(local).toMatchObject({ source: "local", state: "available" });
  expect(local.pools.map((pool) => [pool.kind, pool.total, pool.inUse, pool.attention])).toEqual([
    ["app-user", 5, 5, 3],
    ["named", 1, 0, 0],
  ]);
  // Holders that need a look sort first.
  expect(local.pools[0]!.resources.map((item) => item.id)).toEqual([
    "bob",
    "carol",
    "dave",
    "alice",
    "erin",
  ]);
});

it("summarizes each resource's recent runs as recorded health", async () => {
  const { root, lockRoot } = await project(envText);
  const alice = [{ actor: "buyer", kind: "app-user", resource: "alice" }];
  await run(root, "r1", { startedAt: NOW - 40_000, verdict: "passed", leases: alice });
  await run(root, "r2", { startedAt: NOW - 30_000, verdict: "failed", leases: alice });
  await run(root, "r3", { startedAt: NOW - 20_000, verdict: "canceled", leases: alice });
  await run(root, "r4", { startedAt: NOW - 10_000, verdict: "error", leases: alice });
  // A named resource with the same ID is a different resource.
  await run(root, "r5", {
    startedAt: NOW - 5_000,
    verdict: "passed",
    leases: [{ actor: "buyer", kind: "named", resource: "alice" }],
  });
  const { data } = await read(root, lockRoot);
  expect(row(data, "local", "alice").health).toEqual({
    runs: 4,
    last: { runId: "r4", startedAt: NOW - 10_000, status: "error", word: "Error", tone: "danger" },
    lastPassed: { runId: "r1", startedAt: NOW - 40_000 },
    lastFailed: { runId: "r4", startedAt: NOW - 10_000 },
    failedInARow: 2,
  });
  expect(row(data, "local", "bob").health).toEqual({
    runs: 0,
    last: null,
    lastPassed: null,
    lastFailed: null,
    failedInARow: 0,
  });
  expect(data.history).toEqual({ scanned: 5, limit: 200, skipped: 0 });
  const limited = await read(root, lockRoot, { historyLimit: 2 });
  expect(row(limited.data, "local", "alice").health.runs).toBe(1);
  expect(limited.data.history.scanned).toBe(2);
});

it("lists only runs whose complete log still waits for resources", async () => {
  const { root, lockRoot } = await project(envText);
  await run(root, "waiting", { startedAt: NOW - 1000 });
  await run(root, "leased", {
    startedAt: NOW - 2000,
    leases: [{ actor: "a", kind: "app-user", resource: "bob" }],
  });
  await run(root, "finished", { startedAt: NOW - 3000, verdict: "error" });
  await run(root, "setup", { startedAt: NOW - 4000, phase: "setup" });
  const { data } = await read(root, lockRoot);
  expect(data.waiting).toEqual([{ runId: "waiting", flow: "checkout", startedAt: NOW - 1000 }]);
});

it("reports recorded spend and configured limits without inventing missing ones", async () => {
  const { root, lockRoot } = await project(
    envText,
    "projectId: demo\ndefaults:\n  budget: {usd: 2.5}\nbudgets:\n  T1: {usd: 1}\n  T2: {actions: 3}\n"
  );
  const usage = { inputTokens: 1, outputTokens: 1, actions: 10, minutes: 1.5 };
  await run(root, "metered", {
    startedAt: NOW - 1000,
    verdict: "passed",
    usage: { ...usage, costUsd: 0.25 },
  });
  await run(root, "partial", {
    startedAt: NOW - 2000,
    verdict: "failed",
    usage: { ...usage, costUsd: 0.5, costUnknown: true },
    errorReason: "budget",
  });
  await run(root, "subscription", { startedAt: NOW - 3000, verdict: "passed", usage });
  await run(root, "unfinished", { startedAt: NOW - 4000 });
  await run(root, "damaged", { startedAt: NOW - 5000, verdict: "passed", usage: { actions: -1 } });
  await run(root, "old", {
    startedAt: NOW - 31 * 86_400_000,
    verdict: "passed",
    usage: { ...usage, costUsd: 100 },
  });
  const { data } = await read(root, lockRoot);
  expect(data.budget).toEqual({
    days: 30,
    since: NOW - 30 * 86_400_000,
    runs: 5,
    meteredUsd: 0.75,
    meteredRuns: 2,
    costUnknownRuns: 1,
    unmeteredRuns: 1,
    noUsageRuns: 2,
    stoppedAtBudget: 1,
    actions: 30,
    minutes: 4.5,
    limits: [
      expect.objectContaining({ label: "Cost limit per run", value: "$2.50" }),
      expect.objectContaining({ label: "Cost limit per T1 run", value: "$1.00" }),
      expect.objectContaining({ label: "Ask before batches above", value: null }),
    ],
  });
  const unset = await project(envText);
  const limits = (await read(unset.root, unset.lockRoot)).data.budget.limits;
  expect(limits.map((limit) => limit.value)).toEqual([null, null]);
});

it("shows what it can when the local inventory is missing, shared or invalid", async () => {
  const missing = await project();
  const none = await read(missing.root, missing.lockRoot);
  expect(none.completeness).toBe("complete");
  expect(none.data.inventories).toEqual([
    expect.objectContaining({ source: "local", state: "not-configured", pools: [] }),
  ]);
  const shared = await project(envText);
  await chmod(join(shared.root, ".env.local"), 0o644);
  const open = await read(shared.root, shared.lockRoot);
  expect(open.completeness).toBe("partial");
  expect(open.data.inventories[0]).toMatchObject({ state: "not-private", pools: [] });
  const invalid = await project(
    `QA_RESOURCE_POOLS='{"app-user":{"bad id":{"password":"${PASSWORD}"}}}'\n`
  );
  const bad = await read(invalid.root, invalid.lockRoot);
  expect(bad.data.inventories[0]).toMatchObject({ state: "invalid" });
  expect(JSON.stringify(bad)).not.toContain(PASSWORD);
});

it("refuses another project and reports an unreadable project as unavailable", async () => {
  const { root, lockRoot } = await project(envText);
  const adapter = new ResourcesAdapter(root, "demo", { lockRoot });
  await expect(adapter.resources({ ...context, projectId: "other" })).rejects.toThrow(
    "Project is not accessible"
  );
  await writeFile(join(root, "config.yaml"), "projectId: renamed\n");
  expect(await adapter.resources(context)).toMatchObject({ kind: "error", code: "unavailable" });
});

it("adds the database inventory with database-clock states, or marks it unavailable", async () => {
  const { root, lockRoot } = await project();
  await run(root, "db-run", {
    startedAt: NOW - 9000,
    leases: [{ actor: "seller", kind: "app-user", resource: "u1" }],
  });
  const snapshot: DbLeaseSnapshot = {
    now: new Date(NOW + 5),
    resources: [
      { id: "u1", kind: "app-user" },
      { id: "u2", kind: "app-user" },
      { id: "u3", kind: "app-user" },
      { id: "u4", kind: "app-user" },
    ],
    leases: [
      {
        id: "l1",
        runId: "db-run",
        state: "active",
        expiresAt: NOW - 100,
        // The database says it has not expired yet; Studio does not second-guess it.
        expired: false,
        allocations: [{ actor: "seller", resource: "u1" }],
      },
      {
        id: "l2",
        runId: "remote-run",
        state: "active",
        expiresAt: NOW + 100,
        expired: true,
        allocations: [{ actor: "buyer", resource: "u2" }],
      },
      {
        id: "l3",
        runId: "remote-run-2",
        state: "quarantined",
        expiresAt: NOW - 10,
        expired: true,
        allocations: [{ actor: "buyer", resource: "u3" }],
      },
    ],
  };
  const { data, completeness } = await read(root, lockRoot, {
    db: { read: async (projectId: string) => (projectId === "demo" ? snapshot : Promise.reject()) },
  });
  expect(completeness).toBe("complete");
  const db = data.inventories.find((inventory) => inventory.source === "database")!;
  expect(db.checkedAt).toBe(new Date(NOW + 5).toISOString());
  expect(row(data, "database", "u1")).toMatchObject({
    state: "leased",
    holder: {
      runId: "db-run",
      inProject: true,
      actor: "seller",
      acquiredAt: NOW - 8950,
      process: null,
    },
  });
  expect(row(data, "database", "u2").state).toBe("expired");
  expect(row(data, "database", "u3")).toMatchObject({
    state: "quarantined",
    holder: { runId: "remote-run-2", inProject: false },
  });
  expect(row(data, "database", "u4").state).toBe("available");
  expect(db.pools).toEqual([
    expect.objectContaining({ kind: "app-user", total: 4, inUse: 3, attention: 2 }),
  ]);

  const down = await read(root, lockRoot, {
    db: { read: () => Promise.reject(new Error(`password ${PASSWORD} rejected`)) },
  });
  expect(down.completeness).toBe("partial");
  expect(down.data.inventories[1]).toMatchObject({ source: "database", state: "unavailable" });
  expect(JSON.stringify(down)).not.toContain(PASSWORD);
});
