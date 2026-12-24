import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LOCAL_CAPABILITIES } from "@corvo/qa-inspect/diagnostics";
import { FileRunReader, localLeaseKeys } from "@corvo/qa-inspect/server";
import { NAMED_KIND, ResourcesAdapter } from "./resources-adapter";
import {
  resourcesDbReader,
  type DbClaim,
  type DbSpend,
  type DbWaiting,
  type ResourcesDbReader,
  type RunSpend,
} from "./resources-db";
import type { ResourceRow, Resources } from "./resources-types";

// Lets a test change a file between a path check and the open that reads it.
const files = vi.hoisted(() => ({ beforeOpen: undefined as undefined | ((path: string) => void) }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) => {
      files.beforeOpen?.(String(args[0]));
      return actual.open(...args);
    },
  };
});

const NOW = Date.parse("2026-12-20T12:00:00Z");
const context = { principal: "local-owner", projectId: "demo" } as const;
const PASSWORD = "SENTINEL-password-0001";
const TOKEN = "SENTINEL-token-0002";
const OTP = "SENTINEL-otp-seed-0003";
const DB_PASSWORD = "SENTINEL-database-0004";
const roots: string[] = [];
afterEach(async () => {
  files.beforeOpen = undefined;
  vi.restoreAllMocks();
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
    explored?: boolean;
    leases?: { actor: string; kind: string; resource: string }[];
    phase?: string;
    requested?: Record<string, unknown>[];
    failed?: string;
    usage?: Record<string, unknown>;
    errorReason?: string;
  }
) {
  const directory = join(root, "runs", id);
  await mkdir(directory, { recursive: true });
  const events: Record<string, unknown>[] = [
    { seq: 1, t: 0, kind: "run_phase", phase: "leasing", by: "conductor" },
  ];
  if (options.requested)
    events.push({
      seq: 2,
      t: 40,
      kind: "lease_requested",
      resources: options.requested,
      by: "conductor",
    });
  if (options.failed)
    events.push({ seq: 2, t: 45, kind: "lease_failed", reason: options.failed, by: "conductor" });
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
      ...(options.explored && {
        exploration: { stop: "completed", finishedAt: options.startedAt + 1000 },
      }),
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
const NO_SPEND: DbSpend["elsewhere"] = {
  runs: 0,
  meteredUsd: 0,
  meteredRuns: 0,
  costUnknownRuns: 0,
  unmeteredRuns: 0,
  noUsageRuns: 0,
  stoppedAtBudget: 0,
  actions: 0,
  minutes: 0,
};
function database(
  resources: { id: string; kind: string; account?: number; claim?: DbClaim }[],
  other: {
    elsewhere?: Partial<DbSpend["elsewhere"]>;
    shared?: Record<string, RunSpend>;
    waiting?: Partial<DbWaiting>;
    truncated?: boolean;
  } = {}
): ResourcesDbReader {
  return {
    inventory: async (projectId) => {
      if (projectId !== "demo") throw new Error("Wrong project");
      return {
        truncated: other.truncated ?? false,
        resources: resources.map((item, index) => ({ claim: null, account: index, ...item })),
      };
    },
    spend: async () => ({
      elsewhere: { ...NO_SPEND, ...other.elsewhere },
      shared: new Map(Object.entries(other.shared ?? {})),
    }),
    waiting: async () => ({
      runs: [],
      more: 0,
      unread: 0,
      known: new Set(),
      ...other.waiting,
    }),
  };
}
const claim = (runId: string, extra: Partial<DbClaim> = {}): DbClaim => ({
  runId,
  state: "active",
  expiresAt: NOW + 60_000,
  expired: false,
  actor: "buyer",
  heldAs: null,
  ...extra,
});

it("masks private values in every field that leaves the server", async () => {
  // The same value sits in each place that outside text can come from.
  const leak = "SENTINEL-shared-0009";
  const env = [
    `QA_RESOURCES='${JSON.stringify({ [leak]: { password: PASSWORD } })}'`,
    `QA_RESOURCE_POOLS='${JSON.stringify({
      ...resources.QA_RESOURCE_POOLS,
      [leak]: { [TOKEN]: { token: "unrelated-token-value" } },
    })}'`,
    // Not a resource: only the CLI's classification of private variables covers it.
    `QA_WEBHOOK_SECRET=${leak}`,
  ].join("\n");
  const { root, lockRoot } = await project(
    env,
    `projectId: demo\nbudgets:\n  ${leak}: {usd: 1}\n  T1: {usd: 2}\n`
  );
  const keys = localLeaseKeys("alice", resources.QA_RESOURCE_POOLS["app-user"].alice);
  await lock(lockRoot, keys.name, {
    pid: 1,
    hostname: "this-host",
    startedAt: NOW - 1000,
    runId: `run-${leak}`,
    resource: `alice-${OTP}`,
    expiresAt: NOW + 60_000,
  });
  await run(root, `run-${leak}`, {
    startedAt: NOW - 9000,
    leases: [{ actor: leak, kind: "app-user", resource: `alice-${OTP}` }],
    verdict: "passed",
  });
  await run(root, `health-${leak}`, {
    startedAt: NOW - 8000,
    leases: [{ actor: "a", kind: "app-user", resource: "bob" }],
    verdict: leak,
  });
  await run(root, `waits-${leak}`, {
    startedAt: NOW - 5000,
    flow: `login with ${OTP}`,
    requested: [
      { actor: leak, kind: "app-user", count: 9, step: leak },
      { actor: "$flow", kind: NAMED_KIND, count: 1, resource: leak },
    ],
  });
  const db = database(
    [{ id: leak, kind: leak, claim: claim(leak, { actor: leak, heldAs: `db-${DB_PASSWORD}` }) }],
    {
      waiting: {
        runs: [
          {
            id: `shared-${leak}`,
            flow: DB_PASSWORD,
            since: NOW - 6000,
            requested: [{ actor: leak, kind: leak, count: 1, step: leak }],
          },
        ],
      },
    }
  );
  const result = await read(root, lockRoot, { db, secrets: [DB_PASSWORD] });
  const text = JSON.stringify(result);
  for (const secret of [leak, PASSWORD, TOKEN, OTP, DB_PASSWORD, "unrelated-token-value"])
    expect(text).not.toContain(secret);
  // A masked ID stays readable as text but offers nothing to link to.
  expect(row(result.data, "local", "alice").holder).toMatchObject({
    run: { runId: "run-[redacted]", linkId: null },
    recorded: true,
    actor: "[redacted]",
    heldAs: "alice-[redacted]",
  });
  expect(row(result.data, "local", "bob").health.last).toMatchObject({
    run: { runId: "health-[redacted]", linkId: null },
    status: "unknown",
  });
  expect(result.data.waiting.runs).toMatchObject([
    { run: { runId: "waits-[redacted]", linkId: null }, flow: "login with [redacted]" },
    { run: { runId: "shared-[redacted]", linkId: null }, flow: "[redacted]" },
  ]);
  // Only the tiers a flow can have are limits.
  expect(result.data.budget.limits.map((limit) => limit.scope)).toEqual(["run", "T1", "batch"]);
});

it("keeps Studio's own words when a short password equals one", async () => {
  const { root, lockRoot } = await project(
    `QA_RESOURCE_POOLS='${JSON.stringify({ "app-user": { alice: { password: "available" }, bob: { password: "local" }, carol: { password: "a" } } })}'\n`
  );
  const { data } = await read(root, lockRoot);
  expect(data.inventories[0]).toMatchObject({ source: "local", state: "available" });
  expect(data.timeZone).toBe("Asia/Taipei");
  // The one-letter password masks every outside name, and still no state.
  expect(data.inventories[0]!.pools[0]!.resources.map((item) => item.state)).toEqual([
    "available",
    "available",
    "available",
  ]);
  expect(data.inventories[0]!.pools[0]!.resources.map((item) => item.id)).not.toContain("alice");
});

const manifest = {
  module: "./registry.ts",
  exportName: "createRegistry",
  publicEnv: ["QA_SENDER_NAME"],
  hooks: ["fixture.seed"],
};
async function withManifest(value: unknown) {
  const { root, lockRoot } = await project(
    `${envText}\nQA_SENDER_NAME=checkout-suite\nQA_OTHER_NAME=returns-suite\n`
  );
  await mkdir(join(root, "hooks"));
  await writeFile(join(root, "hooks", "registry.ts"), 'throw new Error("must not be imported");');
  await writeFile(join(root, "hooks", "registry.json"), JSON.stringify(value));
  await run(root, "w1", { startedAt: NOW - 1000, flow: "checkout-suite" });
  await run(root, "w2", { startedAt: NOW - 2000, flow: "returns-suite" });
  return (await read(root, lockRoot)).data.waiting.runs.map((item) => item.flow);
}
it("leaves values readable that a valid consumer manifest declares public", async () => {
  expect(await withManifest(manifest)).toEqual(["checkout-suite", "[redacted]"]);
});
it.each([
  ["no exportName", { ...manifest, exportName: undefined }],
  ["no hooks", { ...manifest, hooks: undefined }],
  ["a duplicate hook", { ...manifest, hooks: ["fixture.seed", "fixture.seed"] }],
  ["an unknown field", { ...manifest, private: false }],
  ["a missing module", { ...manifest, module: "./absent.ts" }],
])("treats nothing as public when the CLI refuses the manifest: %s", async (_, value) => {
  expect(await withManifest(value)).toEqual(["[redacted]", "[redacted]"]);
});

it("shows nothing when there are more values than the masking can hold", async () => {
  const { root, lockRoot } = await project(
    `QA_RESOURCES='${JSON.stringify({ big: { password: "x".repeat(70_000) } })}'\n`
  );
  expect(await new ResourcesAdapter(root, "demo", { lockRoot }).resources(context)).toMatchObject({
    kind: "error",
    code: "unavailable",
  });
});

it("checks the privacy of the file it reads, not of an earlier one", async () => {
  const { root, lockRoot } = await project(envText);
  const file = join(root, ".env.local");
  files.beforeOpen = (path) => {
    // Another file takes the name after any check of the path.
    if (path === file) {
      rmSync(file);
      writeFileSync(file, envText, { mode: 0o600 });
      chmodSync(file, 0o644);
    }
  };
  const { data, completeness } = await read(root, lockRoot);
  expect(data.inventories[0]).toMatchObject({ state: "not-private", pools: [] });
  expect(completeness).toBe("partial");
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
      run: { runId: "run-live", linkId: "run-live" },
      recorded: true,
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
  expect(row(data, "local", "dave")).toMatchObject({ state: "unknown", holder: { run: null } });
  expect(row(data, "local", "erin")).toMatchObject({
    state: "leased",
    holder: {
      run: { runId: "other-run", linkId: null },
      recorded: false,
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
    last: { run: { runId: "r4", linkId: "r4" }, startedAt: NOW - 10_000, status: "error" },
    lastPassedAt: NOW - 40_000,
    failedInARow: 2,
  });
  expect(row(data, "local", "bob").health).toEqual({
    runs: 0,
    last: null,
    lastPassedAt: null,
    failedInARow: 0,
  });
  expect(data.history).toEqual({ scanned: 5, limit: 200, skipped: 0 });
  const limited = await read(root, lockRoot, { historyLimit: 2 });
  expect(row(limited.data, "local", "alice").health.runs).toBe(1);
  expect(limited.data.history.scanned).toBe(2);
});

it("finds a holder's run beyond the recent history", async () => {
  const { root, lockRoot } = await project(envText);
  const pool = resources.QA_RESOURCE_POOLS["app-user"];
  await run(root, "long-run", {
    startedAt: NOW - 50_000,
    leases: [{ actor: "buyer", kind: "app-user", resource: "alice" }],
  });
  await run(root, "newer", { startedAt: NOW - 1000, verdict: "passed" });
  const owner = { pid: 1, hostname: "this-host", expiresAt: NOW + 60_000 };
  const alice = localLeaseKeys("alice", pool.alice).name;
  await lock(lockRoot, alice, { ...owner, runId: "long-run", resource: "alice" });
  const bob = localLeaseKeys("bob", pool.bob).name;
  await lock(lockRoot, bob, { ...owner, runId: "../escape", resource: "bob" });
  const db = database([{ id: "u1", kind: "app-user", claim: claim("long-run") }]);
  const { data } = await read(root, lockRoot, { historyLimit: 1, db });
  expect(data.history.scanned).toBe(1);
  const holder = {
    run: { runId: "long-run", linkId: "long-run" },
    recorded: true,
    actor: "buyer",
  };
  expect(row(data, "local", "alice").holder).toMatchObject(holder);
  expect(row(data, "database", "u1").holder).toMatchObject(holder);
  // It is a holder, not part of the recent results.
  expect(row(data, "local", "alice").health.runs).toBe(0);
  expect(row(data, "local", "bob").holder).toMatchObject({
    run: { runId: "../escape", linkId: null },
    recorded: false,
  });
});

it("shows what a waiting run needs, since when, and every run that holds some of it", async () => {
  const { root, lockRoot } = await project(envText);
  const pool = resources.QA_RESOURCE_POOLS["app-user"];
  const hold = (id: keyof typeof pool, runId: string, extra: Record<string, unknown> = {}) =>
    lock(lockRoot, localLeaseKeys(id, pool[id]).name, {
      pid: 100,
      hostname: "this-host",
      runId,
      resource: id,
      expiresAt: NOW + 60_000,
      ...extra,
    });
  await hold("alice", "late", { expiresAt: NOW + 90_000 });
  await hold("bob", "soon", { expiresAt: NOW + 30_000 });
  await hold("carol", "late", { expiresAt: NOW + 80_000, pid: 404 });
  // The next lease clears an expired lock, so it is not in the way.
  await hold("dave", "gone", { expiresAt: NOW - 1 });
  // A waiting run can briefly hold part of its own request.
  await hold("erin", "waiting");
  await run(root, "soon", { startedAt: NOW - 9000, phase: "running" });
  await run(root, "waiting", {
    startedAt: NOW - 1000,
    requested: [
      { actor: "buyer", kind: "app-user", count: 2, step: "sign_in" },
      { actor: "$flow", kind: "app-user", count: 1 },
      { actor: "buyer", kind: NAMED_KIND, count: 1, resource: "shared-inbox" },
      { actor: "buyer", kind: "telegram-user", count: 1 },
    ],
  });
  const { data } = await read(root, lockRoot);
  expect(data.waiting).toEqual({
    more: 0,
    unread: 0,
    database: { state: "not-configured" },
    runs: [
      {
        run: { runId: "waiting", linkId: "waiting" },
        source: "local",
        flow: "checkout",
        since: NOW - 960,
        needs: [
          {
            kind: "app-user",
            resource: null,
            count: 3,
            requests: [
              { actor: "buyer", step: "sign_in", count: 2 },
              { actor: "$flow", step: null, count: 1 },
            ],
            pool: { free: 2, total: 5 },
          },
          expect.objectContaining({ resource: "shared-inbox", pool: { free: 1, total: 1 } }),
          expect.objectContaining({ kind: "telegram-user", pool: { free: 0, total: 0 } }),
        ],
        holders: [
          {
            run: { runId: "soon", linkId: "soon" },
            recorded: true,
            state: "leased",
            resources: ["bob"],
            expiresAt: NOW + 30_000,
          },
          {
            run: { runId: "late", linkId: null },
            recorded: false,
            state: "orphaned",
            resources: ["alice", "carol"],
            expiresAt: NOW + 80_000,
          },
        ],
        moreHolders: 0,
      },
    ],
  });
});

it("lists the holder of the other account when a named one also has an alias in the pool", async () => {
  const a = { email: "a@example.test", password: "a-password-1" };
  const b = { email: "b@example.test", password: "b-password-1" };
  const { root, lockRoot } = await project(
    [
      `QA_RESOURCES='${JSON.stringify({ A: a })}'`,
      `QA_RESOURCE_POOLS='${JSON.stringify({ "app-user": { "A-alias": a, B: b }, other: { C: { password: "c-password-1" } } })}'`,
    ].join("\n")
  );
  const owner = { pid: 1, hostname: "this-host", expiresAt: NOW + 60_000 };
  await lock(lockRoot, localLeaseKeys("B", b).name, { ...owner, runId: "holds-b", resource: "B" });
  // Holds nothing the waiting run asked for.
  const c = localLeaseKeys("C", { password: "c-password-1" });
  await lock(lockRoot, c.name, { ...owner, runId: "unrelated", resource: "C" });
  await run(root, "waiting", {
    startedAt: NOW - 1000,
    requested: [
      { actor: "buyer", kind: NAMED_KIND, count: 1, resource: "A" },
      { actor: "seller", kind: "app-user", count: 1 },
    ],
  });
  const { data } = await read(root, lockRoot);
  // Each need alone finds something free, and still B is what the run cannot get.
  expect(data.waiting.runs[0]!.needs).toMatchObject([
    { resource: "A", pool: { free: 1, total: 1 } },
    { kind: "app-user", pool: { free: 1, total: 2 } },
  ]);
  expect(data.waiting.runs[0]!.holders).toMatchObject([
    { run: { runId: "holds-b" }, resources: ["B"] },
  ]);
});

it("still lists a waiting run after more newer runs than the health window has", async () => {
  const { root, lockRoot } = await project(envText);
  const requested = [{ actor: "a", kind: "app-user", count: 1 }];
  await run(root, "waiting", { startedAt: NOW - 100_000, requested });
  for (let index = 0; index < 200; index++)
    await run(root, `newer-${index}`, { startedAt: NOW - 1000 - index, verdict: "passed" });
  const { data } = await read(root, lockRoot);
  expect(data.waiting.runs).toMatchObject([
    { run: { runId: "waiting" }, needs: [{ kind: "app-user", count: 1 }] },
  ]);
  // The health window itself stays the latest 200.
  expect(data.history).toEqual({ scanned: 200, limit: 200, skipped: 0 });
});

it("lists runs that wait for the shared pools with the holders of those pools", async () => {
  const { root, lockRoot } = await project(envText);
  // The same names are leased locally by another run, which shared pools know nothing about.
  const alice = localLeaseKeys("alice", resources.QA_RESOURCE_POOLS["app-user"].alice).name;
  await lock(lockRoot, alice, { pid: 1, runId: "local-holder", resource: "alice" });
  const db = database(
    [
      { id: "u1", kind: "app-user", account: 1, claim: claim("holder", { heldAs: "u1" }) },
      { id: "u1-alias", kind: "app-user", account: 1, claim: claim("holder", { heldAs: "u1" }) },
      // Unlike a local lock, an expired claim still keeps the account.
      { id: "u2", kind: "app-user", account: 2, claim: claim("dead", { expired: true }) },
      { id: "u3", kind: "app-user", account: 3 },
      { id: "u3-alias", kind: "app-user", account: 3 },
      { id: "inbox", kind: "email-inbox", account: 4, claim: claim("reader") },
      { id: "other", kind: "email-inbox", account: 5, claim: claim("unrelated") },
    ],
    {
      waiting: {
        more: 2,
        runs: [
          {
            id: "shared-wait",
            flow: "Search",
            since: NOW - 5000,
            requested: [
              { actor: "buyer", kind: "app-user", count: 2, step: "sign_in" },
              { actor: "buyer", kind: NAMED_KIND, count: 1, resource: "inbox" },
            ],
          },
        ],
      },
    }
  );
  const { data, completeness } = await read(root, lockRoot, { db });
  expect(completeness).toBe("complete");
  expect(data.waiting).toMatchObject({ more: 2, database: { state: "available" } });
  expect(data.waiting.runs).toEqual([
    {
      // No local copy, so there is no page to link to.
      run: { runId: "shared-wait", linkId: null },
      source: "database",
      flow: "Search",
      since: NOW - 5000,
      needs: [
        {
          kind: "app-user",
          resource: null,
          count: 2,
          requests: [{ actor: "buyer", step: "sign_in", count: 2 }],
          pool: { free: 1, total: 3 },
        },
        expect.objectContaining({ resource: "inbox", pool: { free: 0, total: 1 } }),
      ],
      holders: [
        expect.objectContaining({ run: { runId: "holder", linkId: null } }),
        expect.objectContaining({ run: { runId: "dead", linkId: null }, state: "expired" }),
        expect.objectContaining({ run: { runId: "reader", linkId: null }, resources: ["inbox"] }),
      ],
      moreHolders: 0,
    },
  ]);
});

it("lets the database decide whether a run of both stores still waits", async () => {
  const { root, lockRoot } = await project(envText);
  const requested = [{ actor: "a", kind: "app-user", count: 1 }];
  await run(root, "both", { startedAt: NOW - 1000, requested });
  // The database has an answer or a verdict for this one; the local copy is behind.
  await run(root, "leased-there", { startedAt: NOW - 2000, requested });
  await run(root, "only-here", { startedAt: NOW - 2500, requested });
  await run(root, "done-here", { startedAt: NOW - 3000, requested, verdict: "error" });
  await run(root, "explored-here", { startedAt: NOW - 3000, requested, explored: true });
  const wait = (id: string) => ({ id, flow: "checkout", since: NOW - 900, requested });
  const db = database([{ id: "u1", kind: "app-user", claim: claim("holder") }], {
    waiting: {
      runs: [wait("both"), wait("done-here"), wait("explored-here")],
      known: new Set(["both", "leased-there"]),
    },
  });
  const waiting = vi.spyOn(db, "waiting");
  const { data } = await read(root, lockRoot, { db });
  expect(data.waiting.runs).toMatchObject([
    {
      run: { runId: "both", linkId: "both" },
      source: "database",
      holders: [{ run: { runId: "holder" } }],
    },
    { run: { runId: "only-here", linkId: "only-here" }, source: "local", holders: [] },
  ]);
  expect(data.waiting.runs).toHaveLength(2);
  expect(waiting.mock.calls[0]![0]).toBe("demo");
  expect([...waiting.mock.calls[0]![1]].sort()).toEqual(["both", "leased-there", "only-here"]);
});

it("shortens a long name only after masking it, and passes on what could not be read", async () => {
  const { root, lockRoot } = await project(envText);
  // Cutting first would leave the start of the password, which no longer matches anything.
  const step = "s".repeat(250) + PASSWORD + "tail".repeat(10);
  const db = database([], {
    waiting: {
      unread: 1,
      runs: [
        {
          id: "w1",
          flow: "f".repeat(255) + "\u{1F600}",
          since: NOW - 1000,
          requested: [{ actor: "a", kind: "app-user", count: 1, step }],
        },
      ],
    },
  });
  const { data, completeness } = await read(root, lockRoot, { db });
  expect(completeness).toBe("partial");
  expect(data.waiting.unread).toBe(1);
  const [wait] = data.waiting.runs;
  expect(wait!.needs![0]!.requests[0]!.step).toBe("s".repeat(250) + "[redac…");
  expect(wait!.flow).toBe("f".repeat(255) + "…");
});

it("counts the waiting runs and holders that one page leaves out", async () => {
  const accounts = Object.fromEntries(
    Array.from({ length: 101 }, (_, index) => [`u${index}`, { password: `password-${index}` }])
  );
  const { root, lockRoot } = await project(
    `QA_RESOURCE_POOLS='${JSON.stringify({ "app-user": accounts })}'\n`
  );
  for (const [id, value] of Object.entries(accounts))
    await lock(lockRoot, localLeaseKeys(id, value).name, { runId: `run-${id}`, resource: id });
  const requested = [{ actor: "a", kind: "app-user", count: 1 }];
  for (let index = 0; index < 201; index++)
    await run(root, `w-${index}`, { startedAt: NOW - 1000 - index, requested });
  const { data } = await read(root, lockRoot);
  expect(data.waiting.runs).toHaveLength(200);
  expect(data.waiting.more).toBe(1);
  expect(data.waiting.runs[0]!.holders).toHaveLength(100);
  expect(data.waiting.runs[0]!.moreHolders).toBe(1);
});

it("counts two names of one account as one free resource", async () => {
  const account = { email: "one@example.test", password: "one-password-1" };
  const { root, lockRoot } = await project(
    `QA_RESOURCE_POOLS='${JSON.stringify({ "app-user": { one: account, alias: account } })}'\n`
  );
  await run(root, "waiting", {
    startedAt: NOW - 1000,
    requested: [{ actor: "a", kind: "app-user", count: 2 }],
  });
  const { data } = await read(root, lockRoot);
  expect(data.waiting.runs[0]!.needs![0]!.pool).toEqual({ free: 1, total: 1 });
});

it("lists only runs whose complete log still waits for resources", async () => {
  const { root, lockRoot } = await project(envText);
  const requested = [{ actor: "a", kind: "app-user", count: 1 }];
  // A log from before runs recorded their request.
  await run(root, "old-cli", { startedAt: NOW - 1000 });
  await run(root, "finished-exploration", { startedAt: NOW - 500, explored: true });
  await run(root, "leased", {
    startedAt: NOW - 2000,
    requested,
    leases: [{ actor: "a", kind: "app-user", resource: "bob" }],
  });
  await run(root, "gave-up", { startedAt: NOW - 2500, requested, failed: "timeout" });
  await run(root, "finished", { startedAt: NOW - 3000, requested, verdict: "error" });
  await run(root, "setup", { startedAt: NOW - 4000, phase: "setup" });
  const { data } = await read(root, lockRoot);
  expect(data.waiting.runs).toEqual([
    {
      run: { runId: "old-cli", linkId: "old-cli" },
      source: "local",
      flow: "checkout",
      since: NOW - 1000,
      needs: null,
      holders: [],
      moreHolders: 0,
    },
  ]);
});

it("says the pools are unread instead of blaming a run when the inventory is invalid", async () => {
  const { root, lockRoot } = await project("QA_RESOURCE_POOLS='not json'\n");
  await run(root, "waiting", {
    startedAt: NOW - 1000,
    requested: [{ actor: "a", kind: "app-user", count: 1 }],
  });
  const { data } = await read(root, lockRoot);
  expect(data.waiting.runs[0]).toMatchObject({ needs: [{ pool: null }], holders: [] });
});

it("shows the saved doctor check of the account pool with its time", async () => {
  const { root, lockRoot } = await project(envText);
  const check = async () => (await read(root, lockRoot)).data.inventories[0]!.check;
  expect(await check()).toEqual({ status: "not-checked", checkedAt: null });
  const summary = (status: string, checkedAt: string | null, projectId = "demo") =>
    writeFile(
      join(root, "doctor-summary.json"),
      JSON.stringify({
        schemaVersion: 1,
        source: "local-cli",
        projectId,
        target: "local",
        capturedAt: "2026-12-20T11:00:00.000Z",
        timeZone: "UTC",
        presence: [],
        checks: [{ id: "accounts", status, checkedAt }],
        supported: LOCAL_CAPABILITIES,
      })
    );
  await summary("failed", "2026-12-20T10:30:00.000Z");
  expect(await check()).toEqual({ status: "failed", checkedAt: "2026-12-20T10:30:00.000Z" });
  await summary("not_checked", null);
  expect(await check()).toEqual({ status: "not-checked", checkedAt: null });
  await summary("passed", "2026-12-20T10:30:00.000Z", "another-project");
  expect(await check()).toEqual({ status: "unreadable", checkedAt: null });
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
    sources: { local: 5, database: { state: "not-configured", runs: 0 } },
    limits: [
      { scope: "run", usd: 2.5 },
      { scope: "T1", usd: 1 },
      { scope: "batch", usd: null },
    ],
  });
  const unset = await project(envText);
  const limits = (await read(unset.root, unset.lockRoot)).data.budget.limits;
  expect(limits.map((limit) => limit.usd)).toEqual([null, null]);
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

it("adds the database inventory with the claims and clock the database decided", async () => {
  const { root, lockRoot } = await project();
  await run(root, "db-run", {
    startedAt: NOW - 9000,
    leases: [{ actor: "seller", kind: "app-user", resource: "u1" }],
  });
  const db = database([
    // The database says it has not expired yet; Studio does not second-guess it.
    { id: "u1", kind: "app-user", claim: claim("db-run", { expiresAt: NOW - 100, heldAs: "u1" }) },
    // Another name of the leased account cannot be leased either.
    { id: "u1-alias", kind: "app-user", claim: claim("db-run", { heldAs: "u1" }) },
    { id: "u2", kind: "app-user", claim: claim("remote-run", { expired: true }) },
    {
      id: "u3",
      kind: "app-user",
      claim: claim("remote-run-2", { state: "quarantined", expired: true }),
    },
    { id: "u4", kind: "app-user" },
  ]);
  const { data, completeness } = await read(root, lockRoot, { db });
  expect(completeness).toBe("complete");
  expect(row(data, "database", "u1")).toMatchObject({
    state: "leased",
    holder: {
      run: { runId: "db-run", linkId: "db-run" },
      recorded: true,
      actor: "buyer",
      process: null,
      heldAs: null,
    },
  });
  expect(row(data, "database", "u1-alias")).toMatchObject({
    state: "leased",
    holder: { heldAs: "u1" },
  });
  expect(row(data, "database", "u2").state).toBe("expired");
  expect(row(data, "database", "u3")).toMatchObject({
    state: "quarantined",
    holder: { run: { runId: "remote-run-2", linkId: null }, recorded: false },
  });
  expect(row(data, "database", "u4").state).toBe("available");
  const shared = data.inventories.find((inventory) => inventory.source === "database")!;
  expect(shared.pools).toEqual([
    expect.objectContaining({ kind: "app-user", total: 5, inUse: 4, attention: 2 }),
  ]);
  // Doctor only checks the local pool.
  expect(shared.check).toBeNull();
  const cut = await read(root, lockRoot, { db: database([], { truncated: true }) });
  expect(cut).toMatchObject({ completeness: "partial" });
  expect(cut.data.inventories[1]).toMatchObject({ truncated: true });
});

const recorded = (extra: Partial<RunSpend> = {}): RunSpend => ({
  measured: true,
  costUsd: null,
  costUnknown: false,
  stoppedAtBudget: false,
  actions: null,
  minutes: null,
  ...extra,
});
it("adds the runs that only the database has to the local ones", async () => {
  const { root, lockRoot } = await project(envText);
  const usage = { inputTokens: 1, outputTokens: 1, actions: 10, minutes: 1.5 };
  await run(root, "here", {
    startedAt: NOW - 1000,
    verdict: "passed",
    usage: { ...usage, costUsd: 0.1 },
  });
  await run(root, "old", { startedAt: NOW - 31 * 86_400_000, verdict: "passed" });
  const elsewhere = {
    runs: 3,
    meteredUsd: 0.2,
    meteredRuns: 2,
    noUsageRuns: 1,
    actions: 5,
    minutes: 2,
    stoppedAtBudget: 1,
  };
  const db = database([], { elsewhere });
  const spend = vi.spyOn(db, "spend");
  const { data } = await read(root, lockRoot, { db });
  expect(spend).toHaveBeenCalledExactlyOnceWith("demo", NOW - 30 * 86_400_000, ["here"]);
  expect(data.budget).toMatchObject({
    runs: 4,
    meteredUsd: 0.3,
    meteredRuns: 3,
    noUsageRuns: 1,
    stoppedAtBudget: 1,
    actions: 15,
    minutes: 3.5,
    sources: { local: 1, database: { state: "available", runs: 3 } },
  });
});

it("takes a price from the database when the local copy of the run has none", async () => {
  const { root, lockRoot } = await project(envText);
  await run(root, "copied", { startedAt: NOW - 1000, verdict: "passed" });
  const db = database([], {
    shared: { copied: recorded({ costUsd: 0.75, actions: 4, minutes: 2, stoppedAtBudget: true }) },
  });
  expect((await read(root, lockRoot, { db })).data.budget).toMatchObject({
    runs: 1,
    meteredUsd: 0.75,
    meteredRuns: 1,
    noUsageRuns: 0,
    unmeteredRuns: 0,
    stoppedAtBudget: 1,
    actions: 4,
    minutes: 2,
    sources: { local: 1, database: { state: "available", runs: 0 } },
  });
});

it("merges the two records of a run field by field and keeps a recorded cost of zero", async () => {
  const { root, lockRoot } = await project(envText);
  const usage = { inputTokens: 1, outputTokens: 1, actions: 10, minutes: 1.5 };
  // Free is a price: the database's other number does not replace it.
  await run(root, "free-here", {
    startedAt: NOW - 1000,
    verdict: "passed",
    usage: { ...usage, costUsd: 0 },
  });
  await run(root, "free-there", { startedAt: NOW - 2000, verdict: "passed", usage });
  await run(root, "no-price", { startedAt: NOW - 3000, verdict: "passed", usage });
  await run(root, "nothing", { startedAt: NOW - 4000 });
  await run(root, "partly", {
    startedAt: NOW - 5000,
    verdict: "passed",
    usage: { ...usage, costUnknown: true },
  });
  const db = database([], {
    shared: {
      "free-here": recorded({ costUsd: 9, actions: 99, minutes: 99 }),
      "free-there": recorded({ costUsd: 0 }),
      "no-price": recorded({ actions: 99 }),
      nothing: recorded({ measured: false }),
      partly: recorded({ costUsd: 0.5 }),
    },
  });
  expect((await read(root, lockRoot, { db })).data.budget).toMatchObject({
    runs: 5,
    meteredUsd: 0.5,
    meteredRuns: 3,
    costUnknownRuns: 1,
    unmeteredRuns: 1,
    noUsageRuns: 1,
    actions: 40,
    minutes: 6,
  });
});

it("keeps local resources and spend when the database or its settings fail", async () => {
  const { root, lockRoot } = await project(envText);
  await run(root, "here", { startedAt: NOW - 1000 });
  const fail = () => Promise.reject(new Error(`password ${PASSWORD} rejected`));
  const refused = resourcesDbReader(`mysql://qa:${DB_PASSWORD}@db.example.test/qa`)!;
  for (const db of [{ inventory: fail, spend: fail, waiting: fail }, refused]) {
    const { data, completeness } = await read(root, lockRoot, { db });
    expect(completeness).toBe("partial");
    expect(data.inventories).toMatchObject([
      { source: "local", state: "available" },
      { source: "database", state: "unavailable" },
    ]);
    expect(data.budget).toMatchObject({
      runs: 1,
      sources: { local: 1, database: { state: "unavailable", runs: 0 } },
    });
    expect(JSON.stringify(data)).not.toMatch(/SENTINEL|rejected|refused/);
  }
  // One failed read does not hide the other.
  const half = { ...database([{ id: "u1", kind: "app-user" }]), spend: fail };
  const partly = await read(root, lockRoot, { db: half });
  expect(partly.completeness).toBe("partial");
  expect(partly.data.inventories[1]).toMatchObject({ state: "available" });
  // A database without the latest migration has no waits to read, and everything else.
  const older = { ...database([{ id: "u1", kind: "app-user" }]), waiting: fail };
  const without = await read(root, lockRoot, { db: older });
  expect(without.completeness).toBe("partial");
  expect(without.data).toMatchObject({
    inventories: [{}, { state: "available" }],
    waiting: { runs: [{ run: { runId: "here" } }], database: { state: "unavailable" } },
    budget: { sources: { database: { state: "available" } } },
  });
});

it("counts every run of the period in one pass over a large store", async () => {
  const { root, lockRoot } = await project(envText);
  const total = 10_001;
  await mkdir(join(root, "runs"));
  const usage = { inputTokens: 1, outputTokens: 1, actions: 1, minutes: 1, costUsd: 0.01 };
  for (let start = 0; start < total; start += 200)
    await Promise.all(
      Array.from({ length: Math.min(200, total - start) }, async (_, offset) => {
        const id = `run-${start + offset}`;
        await mkdir(join(root, "runs", id));
        await writeFile(
          join(root, "runs", id, "run.json"),
          JSON.stringify({
            run: { id, flow: "checkout", startedAt: NOW - 1 - start - offset },
            eventIndex: { bytes: 0, count: 0, lastSeq: 0, lastT: 0 },
            result: { verdict: "passed", finishedAt: NOW, usage },
          })
        );
      })
    );
  const scan = vi.spyOn(FileRunReader.prototype, "scanRuns");
  const list = vi.spyOn(FileRunReader.prototype, "listRuns");
  const { data, completeness } = await read(root, lockRoot);
  expect(completeness).toBe("complete");
  expect(data.budget).toMatchObject({ runs: total, meteredRuns: total, meteredUsd: 100.01 });
  expect(data.history).toEqual({ scanned: 200, limit: 200, skipped: 0 });
  expect(scan).toHaveBeenCalledOnce();
  expect(list).not.toHaveBeenCalled();
}, 60_000);
