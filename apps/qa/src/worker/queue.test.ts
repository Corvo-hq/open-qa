import { EventEmitter } from "node:events";
import { createClassificationRegistry } from "@corvo/qa-engine";
import { DbLeasePool } from "../adapters/db-lease-pool";
import { PgClassificationStore } from "../adapters/pg-classification-store";
import { PgRunStore } from "../adapters/pg-run-store";
import { importResources } from "../db/resources";
import { MemoryEventObjects } from "../db/testing/event-objects";
import { jobRunStore } from "./store";
import { startQaWorker, installWorkerSignals } from "./worker";
import { lockJob, type JobClaim } from "./queue";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QaDatabase, migrateQa } from "../db/database";
import { postgresFixture } from "../db/testing/postgres";
import { PgJobQueue } from "./queue";
import { PgFlowStatus } from "../db/flow-status";

let fixture: Awaited<ReturnType<typeof postgresFixture>>;
let a: QaDatabase;
let b: QaDatabase;
beforeAll(async () => {
  fixture = await postgresFixture();
  if (!fixture) throw new Error("Worker tests require local Docker PostgreSQL");
  a = new QaDatabase(fixture.url);
  b = new QaDatabase(fixture.url);
  await migrateQa(a);
}, 120_000);
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await fixture?.cleanup();
});
beforeEach(async () => {
  await a.pool.query(
    "TRUNCATE qa.batches,qa.runs,qa.jobs,qa.leases,qa.lease_resources,qa.flow_statuses,qa.flow_results,qa.quarantine_notifications CASCADE"
  );
  await a.pool.query("UPDATE qa.worker_slots SET project_id=NULL,job_id=NULL");
});
async function seed(count: number, project = "project") {
  await a.pool.query(
    "INSERT INTO qa.batches(project_id,id,trigger,created_by,commit) VALUES($1,'batch','developer','trusted-user',$2)",
    [project, "a".repeat(40)]
  );
  await a.pool.query(
    "INSERT INTO qa.server_submissions(project_id,principal_id,idempotency_key,fingerprint,batch_id,response) VALUES($1,'trusted-user','key','hash','batch',$2)",
    [
      project,
      {
        request: {
          flows: ["flow"],
          target: "local",
          runtime: "claude-code",
          modelAccess: "personal",
          retries: 1,
        },
      },
    ]
  );
  for (let i = 0; i < count; i++) {
    await a.pool.query(
      "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at) VALUES($1,$2,'batch','flow',0)",
      [project, `run-${i}`]
    );
    await a.pool.query(
      "INSERT INTO qa.jobs(project_id,id,run_id,available_at) VALUES($1,$2,$3,clock_timestamp()+$4 * interval '1 millisecond')",
      [project, `job-${i}`, `run-${i}`, -1000 + i]
    );
  }
}
const queue = (db = a) => new PgJobQueue(db, ["project", "other"]);
it("rejects generic PostgreSQL run metadata as a classification write", async () => {
  await seed(1);
  const q = queue();
  const job = (await q.claim("worker", 1))!;
  const objects = new MemoryEventObjects();
  const input = {
    flow: job.flow,
    startedAt: 0,
    metadata: { failureClassification: { category: "product-bug" } },
  };
  const pgStore = new PgRunStore(a, job.projectId, objects);
  await expect(pgStore.createRun({ ...input, id: "other-run" })).rejects.toThrow(
    "Set failure classification through the classification store"
  );
  expect(await pgStore.getRun("other-run")).toBeUndefined();

  await expect(jobRunStore(q, job, objects).createRun({ ...input, id: job.runId })).rejects.toThrow(
    "Set failure classification through the classification store"
  );
  const run = await pgStore.getRun(job.runId);
  expect(run?.run.id).toBe(job.runId);
  expect(run?.run.metadata?.failureClassification).toBeUndefined();
});

describe("PostgreSQL job ownership", () => {
  it("releases deferred callbacks after another live queue recovers cleanup", async () => {
    await seed(1);
    const origin = queue();
    const other = queue(b);
    const notify = vi.fn(async () => {});
    const job = (await origin.claim("worker", 1))!;
    await origin.start(job);
    origin.deferClassificationNotification(job, notify);
    await origin.finish(job, { verdict: "passed", cleanupConfirmed: false });
    const retained = (origin as unknown as { classificationNotifications: Map<string, unknown> })
      .classificationNotifications;
    expect(retained.size).toBe(1);
    await origin.pendingCleanup();
    expect(retained.size).toBe(1); // Unconfirmed cleanup can still complete on this instance.
    await other.recover((await other.pendingCleanup())[0]!, async () => {});
    expect(
      (await a.pool.query("SELECT cleaned_at FROM qa.jobs")).rows[0].cleaned_at
    ).not.toBeNull();
    expect(notify).not.toHaveBeenCalled(); // Classification delivery is best-effort across instances.
    await origin.pendingCleanup();
    expect(retained.size).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });
  it("preserves a local completion notification during a concurrent cleanup scan", async () => {
    await seed(1);
    const q = queue();
    const notify = vi.fn(async () => {});
    const job = (await q.claim("worker", 1))!;
    await q.start(job);
    q.deferClassificationNotification(job, notify);
    const transaction = a.transaction.bind(a);
    const intercept = vi.spyOn(a, "transaction").mockImplementationOnce(async (action) => {
      const result = await transaction(action);
      await q.pendingCleanup(); // The cleanup commit is visible before finish resumes.
      return result;
    });
    try {
      await q.finish(job, { verdict: "passed", cleanupConfirmed: true });
      expect(notify).toHaveBeenCalledExactlyOnceWith([job.runId]);
    } finally {
      intercept.mockRestore();
    }
  });
  it("counts one flaky execution per verified successful retry and quarantines only the third", async () => {
    await seed(0);
    const q = queue();
    const states = new PgFlowStatus(a, "project");
    await states.baseline(["flow"], "baseline-test");
    for (let i = 0; i < 3; i++) {
      await a.pool.query(
        "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at) VALUES('project',$1,'batch','flow',0)",
        [`first-${i}`]
      );
      await a.pool.query("INSERT INTO qa.jobs(project_id,id,run_id) VALUES('project',$1,$1)", [
        `first-${i}`,
      ]);
      const first = (await q.claim("worker", 1))!;
      await q.start(first);
      await q.finish(first, {
        verdict: "failed",
        cleanupConfirmed: true,
        verifiedRevision: "a".repeat(40),
      });
      expect((await states.get("flow"))?.flakyStreak ?? 0).toBe(i);
      const retry = (await q.claim("worker", 1))!;
      expect(retry.retryOf).toBe(first.runId);
      await q.start(retry);
      await q.finish(retry, {
        verdict: "passed",
        cleanupConfirmed: true,
        verifiedRevision: "a".repeat(40),
      });
      await q.release(retry); // Duplicate cleanup must not count twice.
      expect(await states.get("flow")).toMatchObject({
        flakyStreak: i + 1,
        status: i === 2 ? "quarantined" : "active",
      });
    }
    expect((await a.pool.query("SELECT * FROM qa.flow_results")).rowCount).toBe(3);
    expect((await a.pool.query("SELECT * FROM qa.quarantine_notifications")).rowCount).toBe(1);
  });
  it("claims the same job once across independent connections", async () => {
    await seed(1);
    const claims = await Promise.all([queue().claim("worker-a", 8), queue(b).claim("worker-b", 8)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({ runId: "run-0", createdBy: "trusted-user" });
  });
  it("atomically enforces eight slots across projects and worker limits", async () => {
    await seed(10);
    await seed(10, "other");
    const claims = (
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => queue(i % 2 ? a : b).claim(`worker-${i}`, 8))
      )
    ).filter(Boolean);
    expect(claims).toHaveLength(8);
    expect(new Set(claims.map((claim) => `${claim!.projectId}/${claim!.jobId}`)).size).toBe(8);
    expect(await queue().claim("extra", 8)).toBeUndefined();
  });
  it("rejects stale epochs after expiry and keeps capacity quarantined until cleanup", async () => {
    await seed(1);
    const q = queue();
    const claim = (await q.claim("worker-a", 1))!;
    await q.start(claim);
    await a.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
    expect(await q.expire()).toBe(1);
    await expect(q.heartbeat(claim)).rejects.toThrow("Stale job");
    await expect(q.finish(claim, { verdict: "passed", cleanupConfirmed: true })).rejects.toThrow(
      "Stale job"
    );
    const lost = await q.pendingCleanup();
    expect(lost).toHaveLength(1);
    expect((await a.pool.query("SELECT verdict,reason FROM qa.runs")).rows[0]).toMatchObject({
      verdict: "error",
      reason: "worker-lost",
    });
    expect(await q.claim("worker-b", 8)).toBeUndefined();
    await q
      .recover(lost[0]!, async () => {
        throw new Error("kill failed");
      })
      .catch(() => {});
    expect(await q.claim("worker-b", 8)).toBeUndefined();
    await q.recover((await q.pendingCleanup())[0]!, async () => {});
    const retry = (await q.claim("worker-b", 8))!;
    expect(retry.runId).not.toBe(claim.runId);
    expect(retry.retryOf).toBe(claim.runId);
    expect(BigInt(retry.epoch)).toBeGreaterThan(BigInt(claim.epoch));
    await expect(q.release(claim)).rejects.toThrow("Stale job");
  });
  it("keeps a cancellation canceled and unretried when its worker is lost", async () => {
    await seed(1);
    const q = queue();
    const claim = (await q.claim("worker-a", 1))!;
    await q.start(claim);
    await a.pool.query("UPDATE qa.jobs SET state='cancel-requested'");
    await a.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
    expect(await q.expire()).toBe(1);
    expect((await a.pool.query("SELECT state FROM qa.jobs")).rows[0].state).toBe("lost");
    expect((await a.pool.query("SELECT verdict,reason,phase FROM qa.runs")).rows[0]).toEqual({
      verdict: "canceled",
      reason: null,
      phase: "finished",
    });
    await q.recover((await q.pendingCleanup())[0]!, async () => {});
    expect(
      (await a.pool.query("SELECT * FROM qa.jobs WHERE retry_of=$1", [claim.runId])).rowCount
    ).toBe(0);
    expect(await q.claim("worker-b", 8)).toBeUndefined();
    expect(
      (await a.pool.query("SELECT * FROM qa.worker_slots WHERE job_id IS NOT NULL")).rowCount
    ).toBe(0);
  });
});

it("limits claims for the same worker across independent queues", async () => {
  await seed(4);
  expect(await queue().claim("shared-worker", 1)).toBeDefined();
  expect(await queue(b).claim("shared-worker", 1)).toBeUndefined();
  expect(await queue(b).claim("another-worker", 1)).toBeDefined();
});
it("skips a locked oldest job then returns to it without starvation", async () => {
  await seed(3);
  const blocker = await a.pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("SELECT id FROM qa.jobs WHERE id='job-0' FOR UPDATE");
  try {
    expect((await queue(b).claim("worker", 8))?.runId).toBe("run-1");
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  expect((await queue(b).claim("worker", 8))?.runId).toBe("run-0");
});
it.each([
  [
    "identity",
    "UPDATE qa.batches SET created_by=NULL WHERE project_id='project'",
    "invalid-job-identity",
  ],
  [
    "request",
    "UPDATE qa.server_submissions SET response='{\"request\":{\"retries\":2}}' WHERE project_id='project'",
    "invalid-job-request",
  ],
  [
    "submission",
    "DELETE FROM qa.server_submissions WHERE project_id='project'",
    "invalid-job-identity",
  ],
])("K338 skips a poisoned %s without blocking another project", async (_kind, corrupt, reason) => {
  await seed(1);
  await seed(1, "other");
  await a.pool.query(
    "UPDATE qa.jobs SET available_at=clock_timestamp()-interval '1 day' WHERE project_id='project'"
  );
  await a.pool.query(corrupt);
  const next = await queue(b).claim("worker", 1);
  expect(next?.projectId).toBe("other");
  expect(
    (await a.pool.query("SELECT state,cleaned_at,owner FROM qa.jobs WHERE project_id='project'"))
      .rows[0]
  ).toMatchObject({ state: "done", cleaned_at: expect.any(Date), owner: null });
  expect(
    (await a.pool.query("SELECT verdict,reason,phase FROM qa.runs WHERE project_id='project'"))
      .rows[0]
  ).toEqual({ verdict: "error", reason, phase: "finished" });
  expect(
    (await a.pool.query("SELECT * FROM qa.worker_slots WHERE job_id IS NOT NULL")).rowCount
  ).toBe(1);
  expect(await queue().pendingCleanup()).toEqual([]);
  expect((await a.pool.query("SELECT * FROM qa.jobs WHERE retry_of IS NOT NULL")).rowCount).toBe(0);
  await queue().finish(next!, { verdict: "passed", cleanupConfirmed: true });
  expect(await queue().claim("worker", 1)).toBeUndefined();
});
it("bounds lock retries and rolls back slots; abort never claims work", async () => {
  await seed(1);
  const blocker = await a.pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("LOCK TABLE qa.jobs IN ACCESS EXCLUSIVE MODE");
  const began = performance.now();
  try {
    await expect(queue(b).claim("worker", 8)).rejects.toMatchObject({ code: "55P03" });
    expect(performance.now() - began).toBeLessThan(3000);
    const controller = new AbortController();
    const claim = queue(b).claim("worker", 8, controller.signal);
    controller.abort();
    await expect(claim).rejects.toThrow();
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
  }
  expect(
    (await a.pool.query("SELECT * FROM qa.worker_slots WHERE job_id IS NOT NULL")).rowCount
  ).toBe(0);
});
it("checks expiry after waiting for the heartbeat row lock", async () => {
  await seed(1);
  const q = queue(b);
  const claim = (await q.claim("worker", 8))!;
  const blocker = await a.pool.connect();
  await blocker.query("BEGIN");
  await blocker.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
  const heartbeat = q.heartbeat(claim);
  const denied = expect(heartbeat).rejects.toThrow("Stale job");
  await blocker.query("COMMIT");
  blocker.release();
  await denied;
  expect(await q.expire()).toBe(1);
});
it("a fresh heartbeat wins against an expiry scan and keeps the same epoch", async () => {
  await seed(1);
  const claim = (await queue().claim("worker", 8))!;
  await Promise.all([queue().heartbeat(claim), queue(b).expire()]);
  expect((await a.pool.query("SELECT state,epoch FROM qa.jobs")).rows[0]).toEqual({
    state: "claimed",
    epoch: claim.epoch,
  });
});
it.each([false, true])(
  "schedules one retry and classifies matching verified revisions (custom registry: %s)",
  async (custom) => {
    await seed(1);
    const category = custom ? "recovered-transient" : "flaky";
    const version = custom ? "shipping-v2" : "neutral-v1";
    const registry = custom
      ? createClassificationRegistry({
          projects: {
            project: {
              activeVersion: version,
              versions: [
                {
                  version,
                  categories: [{ id: category, description: "Verified retry passed" }],
                  rules: { retry: category },
                },
              ],
            },
          },
        })
      : createClassificationRegistry();
    const q = new PgJobQueue(a, ["project"], registry);
    const original = (await q.claim("worker", 8))!;
    await q.finish(original, {
      verdict: "failed",
      cleanupConfirmed: true,
      verifiedRevision: "a".repeat(40),
    });
    await q.release(original);
    await q.release(original);
    expect((await a.pool.query("SELECT * FROM qa.jobs WHERE retry_of IS NOT NULL")).rowCount).toBe(
      1
    );
    const retry = (await q.claim("worker", 8))!;
    await q.finish(retry, {
      verdict: "passed",
      cleanupConfirmed: true,
      verifiedRevision: "a".repeat(40),
    });
    const store = new PgClassificationStore(
      a,
      "project",
      undefined,
      registry.forProject("project")
    );
    expect((await store.getClassification(original.runId))?.classification).toMatchObject({
      category,
      taxonomy: { project: "project", version },
      flakiness: "observed",
      classifierVersion: "rules-v1",
    });
    expect(await q.claim("worker", 8)).toBeUndefined();
  }
);
it("keeps a human classification when a matching retry succeeds", async () => {
  await seed(1);
  const q = queue();
  const original = (await q.claim("worker", 8))!;
  const verifiedRevision = "a".repeat(40);
  await q.finish(original, { verdict: "failed", cleanupConfirmed: true, verifiedRevision });
  const store = new PgClassificationStore(b, original.projectId);
  await store.saveClassification(original.runId, {
    category: "test-case",
    confidence: 0.9,
    reason: "Initial prediction",
    source: "model",
  });
  const labeled = await store.labelClassification(original.runId, {
    category: "product-bug",
    reason: "Confirmed manually",
    modifiedBy: "reviewer",
  });
  const retry = (await q.claim("worker", 8))!;
  await q.finish(retry, { verdict: "passed", cleanupConfirmed: true, verifiedRevision });
  expect(await store.getClassification(original.runId)).toEqual(labeled);
});
it("does not label changed revisions flaky and never retries the retry", async () => {
  await seed(1);
  const q = queue();
  const original = (await q.claim("worker", 8))!;
  await q.finish(original, {
    verdict: "failed",
    cleanupConfirmed: true,
    verifiedRevision: "a".repeat(40),
  });
  const retry = (await q.claim("worker", 8))!;
  await q.finish(retry, {
    verdict: "passed",
    cleanupConfirmed: true,
    verifiedRevision: "b".repeat(40),
  });
  expect(
    (await a.pool.query("SELECT classification FROM qa.runs WHERE id=$1", [original.runId])).rows[0]
      .classification
  ).toBeNull();
  expect(await q.claim("worker", 8)).toBeUndefined();
});
it("honors retries=0 and finishes queued and claimed cancellation without retry", async () => {
  await seed(3);
  await a.pool.query(
    "UPDATE qa.server_submissions SET response=jsonb_set(response,'{request,retries}','0')"
  );
  const q = queue();
  const original = (await q.claim("worker", 8))!;
  await q.finish(original, { verdict: "failed", cleanupConfirmed: true });
  const claimed = (await q.claim("worker", 8))!;
  await a.pool.query(
    "UPDATE qa.jobs SET state='cancel-requested' WHERE state IN ('claimed','queued')"
  );
  expect(await q.start(claimed)).toBe(false);
  expect(await q.heartbeat(claimed)).toEqual({ cancelled: true });
  await q.finish(claimed, { verdict: "passed", cleanupConfirmed: true });
  await q.expire();
  expect(await q.claim("worker", 8)).toBeUndefined();
  expect(
    (await a.pool.query("SELECT count(*)::int AS n FROM qa.runs WHERE verdict='canceled'")).rows[0]
      .n
  ).toBe(2);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
it("keeps accounts quarantined and rejects stale run writes, renew and release after recovery", async () => {
  await seed(1);
  await importResources(a, "project", [
    {
      id: "account",
      kind: "app-user",
      canonicalId: "account",
      secretRef: "projects/fake/secrets/account/versions/1",
    },
  ]);
  const q = queue();
  const first = (await q.claim("worker-a", 8))!;
  const pool = new DbLeasePool(
    a,
    "project",
    first.owner,
    async () => ({}),
    (client) => lockJob(client, first)
  );
  const lease = await pool.acquire({
    runId: first.runId,
    actor: "visitor",
    resources: ["account"],
  });
  const store = jobRunStore(q, first, new MemoryEventObjects());
  await store.createRun({ id: first.runId, flow: "flow", startedAt: 1 });
  await a.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
  await q.expire();
  await expect(store.finishRun(first.runId, { verdict: "passed", finishedAt: 2 })).rejects.toThrow(
    "Stale job"
  );
  await expect(pool.renew(lease, 1000)).rejects.toThrow("Stale job");
  await expect(pool.release(lease)).rejects.toThrow("Stale job");
  expect((await a.pool.query("SELECT state FROM qa.leases")).rows[0].state).toBe("quarantined");
  await q.recover((await q.pendingCleanup())[0]!, async () => {
    expect((await a.pool.query("SELECT * FROM qa.lease_claims")).rowCount).toBe(2);
  });
  const retry = (await q.claim("worker-b", 8))!;
  const nextPool = new DbLeasePool(
    b,
    "project",
    retry.owner,
    async () => ({}),
    (client) => lockJob(client, retry)
  );
  const next = await nextPool.acquire({
    runId: retry.runId,
    actor: "visitor",
    resources: ["account"],
  });
  await expect(pool.release(lease)).rejects.toThrow("Stale job");
  expect(
    (await a.pool.query("SELECT DISTINCT lease_id FROM qa.lease_claims")).rows[0].lease_id
  ).toBe(next.id);
  await nextPool.release(next);
});
it("drains eight fake stages on SIGTERM without claiming a ninth job", async () => {
  await seed(9);
  await importResources(
    a,
    "project",
    Array.from({ length: 8 }, (_, i) => ({
      id: `account-${i}`,
      kind: "app-user",
      canonicalId: `account-${i}`,
      secretRef: `projects/fake/secrets/account-${i}/versions/1`,
    }))
  );
  const gate = deferred();
  const running = new Set<string>();
  const execute = vi.fn(async (job: JobClaim, signal: AbortSignal) => {
    const pool = new DbLeasePool(
      a,
      job.projectId,
      job.owner,
      async () => ({}),
      (client) => lockJob(client, job)
    );
    const lease = await pool.acquire(
      {
        runId: job.runId,
        actor: "visitor",
        resources: [],
        requests: [{ actor: "visitor", kind: "app-user" }],
      },
      signal
    );
    running.add(lease.id);
    await gate.promise;
    expect(signal.aborted).toBe(false);
    await pool.release(lease);
    return { verdict: "passed" as const, cleanupConfirmed: true };
  });
  const worker = startQaWorker({
    queue: queue(),
    execute,
    stopAndRevoke: async () => {},
    prune: async () => {},
    pollMs: 5,
    heartbeatMs: 20,
    maintenanceMs: 10,
  });
  const signals = new EventEmitter();
  const detach = installWorkerSignals(worker, signals as unknown as NodeJS.Process);
  try {
    await vi.waitFor(() => expect(running.size).toBe(8));
    signals.emit("SIGTERM");
    gate.resolve();
    await worker.done;
    expect(execute).toHaveBeenCalledTimes(8);
    expect((await a.pool.query("SELECT * FROM qa.jobs WHERE state='queued'")).rowCount).toBe(1);
  } finally {
    detach();
    gate.resolve();
    await worker.stop();
  }
});
it("aborts on a network partition and leaves expiry/recovery to other workers", async () => {
  await seed(1);
  const q = queue();
  const listening = deferred();
  const heartbeat = vi.spyOn(q, "heartbeat").mockImplementation(async () => {
    await listening.promise;
    throw new Error("fake partition");
  });
  const canceled = deferred();
  const worker = startQaWorker({
    queue: q,
    concurrency: 1,
    pollMs: 5,
    heartbeatMs: 10,
    maintenanceMs: 10,
    execute: async (_job, signal) => {
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            canceled.resolve();
            resolve();
          },
          { once: true }
        );
        listening.resolve();
      });
      return { verdict: "passed", cleanupConfirmed: false };
    },
    stopAndRevoke: async () => {
      throw new Error("Not stopped");
    },
    prune: async () => {},
  });
  try {
    await canceled.promise;
    await worker.stop();
    expect((await a.pool.query("SELECT state FROM qa.jobs")).rows[0].state).toBe("running");
    await a.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
    await queue(b).expire();
    expect((await a.pool.query("SELECT reason FROM qa.runs")).rows[0].reason).toBe("worker-lost");
  } finally {
    heartbeat.mockRestore();
    await worker.stop();
  }
});
it("keeps expiry scans running while cleanup is blocked and runs scheduled pruning", async () => {
  await seed(2);
  const q = queue();
  await q.claim("old-a", 8);
  await a.pool.query(
    "UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id='job-0'"
  );
  await q.expire();
  await q.claim("old-b", 8);
  const gate = deferred();
  const prune = vi.fn(async () => {});
  const cleanup = vi.fn(async () => {
    await gate.promise;
    throw new Error("manual recovery required");
  });
  const worker = startQaWorker({
    queue: q,
    execute: async () => {
      throw new Error("No queued work expected");
    },
    stopAndRevoke: cleanup,
    prune,
    pollMs: 5,
    maintenanceMs: 10,
    pruneMs: 20,
  });
  try {
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
    await a.pool.query(
      "UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id='job-1'"
    );
    await vi.waitFor(async () =>
      expect((await a.pool.query("SELECT * FROM qa.jobs WHERE state='lost'")).rowCount).toBe(2)
    );
    await vi.waitFor(() => expect(prune.mock.calls.length).toBeGreaterThan(1));
  } finally {
    const stop = worker.stop();
    gate.resolve();
    await stop;
  }
});

it("runs the existing engine with the queued ID, trusted identity and deferred account release", async () => {
  const { compile, parseFlow } = await import("@corvo/qa-engine");
  const { FakeExecutor, FakeStage, ScriptedRuntime } = await import("@corvo/qa-engine/testing");
  const { createJobExecution } = await import("./execution");
  await seed(1);
  await importResources(a, "project", [
    {
      id: "account",
      kind: "app-user",
      canonicalId: "account",
      secretRef: "projects/fake/secrets/account/versions/1",
    },
  ]);
  const q = queue();
  const job = (await q.claim("worker", 8))!;
  await q.start(job);
  const fake = new FakeExecutor();
  const stage = new FakeStage();
  const identities: unknown[] = [];
  const plan = compile(
    parseFlow({
      key: "flow",
      name: "Flow",
      tier: "T2",
      story: "Check heading",
      record: [],
      lease: "account",
      actors: { visitor: { views: ["web"] } },
      views: { web: { surface: "web" } },
      steps: [{ id: "open", do: "Read heading", expect: [{ "web.visible": { text: "Hello" } }] }],
    })
  );
  const objects = new MemoryEventObjects();
  const execute = createJobExecution({
    queue: q,
    objects,
    resolveResource: async () => ({}),
    credentials: (identity) => {
      identities.push(identity);
      return { resolve: async () => ({ mode: "inherit-login" }) };
    },
    prepare: async () => ({
      plan,
      verifyRevision: async () => "a".repeat(40),
      options: {
        root: ".qa-worker-fixture",
        target: { url: "https://example.test" },
        brief: { qaMd: "Fixture", personas: {} },
        placement: "e2b",
        executor: {
          provision: async (spec, signal) => {
            const handle = await fake.provision(spec, signal);
            return {
              ...handle,
              asyncDispose: async () => {
                expect((await a.pool.query("SELECT * FROM qa.lease_claims")).rowCount).toBe(2);
                await handle.asyncDispose();
              },
            };
          },
        },
        connectStage: () => stage,
        runtime: new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]),
        reviewer: {
          evaluate: async () => ({
            status: "completed" as const,
            reason: "Checked",
            findings: [],
            checks: [],
          }),
        },
        replay: "off",
        replayCache: {
          latest: async () => undefined,
          history: async () => [],
          append: async () => {
            throw new Error("No replay writes");
          },
        },
        hooks: { run: async () => {} },
      },
    }),
    publish: async (_job, _root, redactor) => {
      expect(redactor).toBeDefined();
    },
  });
  const outcome = await execute(job, new AbortController().signal);
  expect(outcome.cleanupConfirmed).toBe(true);
  expect(fake.provisions[0]?.runId).toBe(job.runId);
  expect(fake.handles[0]?.disposed).toBe(true);
  expect(identities[0]).toMatchObject({
    createdBy: "trusted-user",
    requestedBy: "trusted-user",
    projectId: "project",
  });
  expect((await a.pool.query("SELECT * FROM qa.lease_claims")).rowCount).toBe(0);
  expect(objects.data.size).toBeGreaterThan(0);
  await q.finish(job, outcome);
});

it("pins retries to the original observation even when the target changes during the first run", async () => {
  await seed(1);
  await a.pool.query("UPDATE qa.batches SET commit=NULL");
  const q = queue();
  const first = (await q.claim("worker", 8))!;
  await q.recordRevision(first, "a".repeat(40));
  await q.finish(first, { verdict: "failed", cleanupConfirmed: true, verifiedRevision: null });
  const retry = (await q.claim("worker", 8))!;
  expect(retry.commit).toBe("a".repeat(40));
  await q.finish(retry, {
    verdict: "passed",
    cleanupConfirmed: true,
    verifiedRevision: "a".repeat(40),
  });
  expect(
    (await a.pool.query("SELECT classification FROM qa.runs WHERE id=$1", [first.runId])).rows[0]
      .classification
  ).toBeNull();
});
it("fences an upload that finishes after job expiry before publishing its event cursor", async () => {
  await seed(1);
  const q = queue();
  const job = (await q.claim("worker", 8))!;
  const objects = new MemoryEventObjects();
  const store = jobRunStore(q, job, objects);
  await store.createRun({ id: job.runId, flow: "flow", startedAt: 1 });
  objects.afterPut = async () => {
    await a.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
    await queue(b).expire();
  };
  await expect(
    store.appendEvents(job.runId, [
      { seq: 1, t: 1, by: "system", kind: "run_phase", phase: "running" },
    ])
  ).rejects.toThrow("Stale job");
  expect(objects.data.size).toBe(1);
  expect((await a.pool.query("SELECT last_seq FROM qa.runs")).rows[0].last_seq).toBe("0");
  expect((await a.pool.query("SELECT state FROM qa.event_chunks")).rows[0].state).toBe("uploading");
});

it("prunes only known terminal jobs matching project, run and batch", async () => {
  const { createWorkerPruner } = await import("./prune");
  await seed(2);
  const q = queue();
  const finished = (await q.claim("worker", 8))!;
  await q.finish(finished, { verdict: "passed", cleanupConfirmed: true });
  await a.pool.query(
    "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES('project','without-job','batch','flow',0,'passed')"
  );
  const metadata = {
    owner: "open-qa",
    schema: "2",
    projectId: "project",
    runId: finished.runId,
    batchId: "batch",
    template: `open-qa-stage-s:${"a".repeat(20)}`,
    expiresAt: "1",
  };
  const candidates = [
    { id: "finished", metadata },
    { id: "wrong-project", metadata: { ...metadata, projectId: "foreign" } },
    { id: "wrong-batch", metadata: { ...metadata, batchId: "foreign" } },
    { id: "unknown-run", metadata: { ...metadata, runId: "unknown" } },
    { id: "unfinished", metadata: { ...metadata, runId: "run-1" } },
    { id: "without-job", metadata: { ...metadata, runId: "without-job" } },
  ];
  const kill = vi.fn(async () => {});
  await createWorkerPruner(q, {
    create: async () => {
      throw new Error("Unexpected create");
    },
    async *list() {
      yield* candidates;
    },
    kill,
  })();
  expect(kill.mock.calls).toEqual([["finished"]]);
});
it.each(["returns", "throws"])(
  "fences a recovery callback that %s after another worker advances its epoch",
  async (late) => {
    await seed(1);
    const q = queue();
    await q.claim("dead-worker", 8);
    await a.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
    await q.expire();
    const started = deferred();
    const delayed = deferred();
    const first = q.recover((await q.pendingCleanup())[0]!, async () => {
      started.resolve();
      await delayed.promise;
      if (late === "throws") throw new Error("Late cleanup failed");
    });
    const rejected = expect(first).rejects.toThrow(
      late === "throws" ? "Late cleanup failed" : "Stale job recovery"
    );
    await started.promise;
    const other = queue(b);
    await expect(
      other.recover((await other.pendingCleanup())[0]!, async () => {
        throw new Error("Second cleanup failed");
      })
    ).rejects.toThrow("Second cleanup failed");
    delayed.resolve();
    await rejected;
    expect(
      (await a.pool.query("SELECT * FROM qa.worker_slots WHERE job_id IS NOT NULL")).rowCount
    ).toBe(1);
    expect((await a.pool.query("SELECT * FROM qa.jobs WHERE retry_of IS NOT NULL")).rowCount).toBe(
      0
    );
    await other.recover((await other.pendingCleanup())[0]!, async () => {});
    expect(
      (await a.pool.query("SELECT * FROM qa.worker_slots WHERE job_id IS NOT NULL")).rowCount
    ).toBe(0);
    expect((await a.pool.query("SELECT * FROM qa.jobs WHERE retry_of IS NOT NULL")).rowCount).toBe(
      1
    );
  }
);
