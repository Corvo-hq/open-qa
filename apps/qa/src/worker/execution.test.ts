import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { compile, parseFlow, type StageClient } from "@corvo/qa-engine";
import { FakeExecutor, FakeStage, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { QaDatabase, migrateQa } from "../db/database";
import { postgresFixture } from "../db/testing/postgres";
import { MemoryEventObjects } from "../db/testing/event-objects";
import { sha256 } from "../db/event-chunks";
import { E2bExecutor } from "../adapters/e2b-executor";
import { exportDirectory } from "../adapters/e2b-client";
import { PgArtifactCatalog } from "../adapters/gcs/pg-catalog";
import { GcsArtifactStore } from "../adapters/gcs/artifact-store";
import { FakeGcs } from "../adapters/gcs/testing/fake-client";
import { createJobExecution, type WorkerExecution } from "./execution";
import { PgJobQueue, type JobClaim } from "./queue";
import { startQaWorker } from "./worker";
import { importResources } from "../db/resources";
import { PgRunStore } from "../adapters/pg-run-store";
import { JobExecutionError } from "./execution-error";
import { ClassificationNotifier } from "../classification-notifier";
import { PgFlowStatus } from "../db/flow-status";
import { PgClassificationStore } from "../adapters/pg-classification-store";
import { PgQueries } from "../db/queries";
import { buildCtrfReport, selectReportAttempts } from "../report/ctrf";

let fixture: Awaited<ReturnType<typeof postgresFixture>>;
let db: QaDatabase;
let queue: PgJobQueue;
let job: JobClaim;
let root: string;
beforeAll(async () => {
  fixture = await postgresFixture();
  if (!fixture) throw new Error("Worker tests require local Docker PostgreSQL");
  db = new QaDatabase(fixture.url);
  await migrateQa(db);
  queue = new PgJobQueue(db, ["project"]);
}, 120_000);
afterAll(async () => {
  await db?.close();
  await fixture?.cleanup();
});
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qa-worker-execution-"));
  await db.pool.query(
    "TRUNCATE qa.batches,qa.runs,qa.jobs,qa.leases,qa.lease_resources,qa.flow_statuses,qa.flow_results,qa.quarantine_notifications CASCADE"
  );
  await db.pool.query("UPDATE qa.worker_slots SET project_id=NULL,job_id=NULL");
  await db.pool.query(
    "INSERT INTO qa.batches(project_id,id,trigger,created_by,commit) VALUES('project','batch','developer','trusted-user',$1)",
    ["a".repeat(40)]
  );
  await db.pool.query(
    "INSERT INTO qa.server_submissions(project_id,principal_id,idempotency_key,fingerprint,batch_id,response) VALUES('project','trusted-user','key','hash','batch',$1)",
    [
      {
        request: {
          flows: ["flow"],
          target: "local",
          runtime: "claude-code",
          modelAccess: "personal",
          retries: 0,
        },
      },
    ]
  );
  await db.pool.query(
    "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,metadata) VALUES('project','run','batch','flow',$1,'{\"recordKeep\":\"all\"}')",
    [Date.now()]
  );
  await db.pool.query("INSERT INTO qa.jobs(project_id,id,run_id) VALUES('project','job','run')");
  job = (await queue.claim("worker", 1))!;
  await queue.start(job);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});
const plan = compile(
  parseFlow({
    key: "flow",
    name: "Flow",
    tier: "T2",
    story: "Read heading",
    record: [],
    actors: { visitor: { views: ["web"] } },
    views: { web: { surface: "web" } },
    steps: [{ id: "read", do: "Read heading", expect: [{ "web.visible": { text: "Hello" } }] }],
  })
);
it.each([0, 1] as const)(
  "exports prepared suite coverage and case identity after preflight fails (retries: %d)",
  async (retries) => {
    await db.pool.query(
      "UPDATE qa.server_submissions SET response=jsonb_set(response,'{request,retries}',to_jsonb($1::int))",
      [retries]
    );
    job = { ...job, request: { ...job.request, retries } };
    const deps = assembly();
    const prepared = await deps.prepare(job, new AbortController().signal);
    prepared.plan = {
      ...prepared.plan,
      acceptance: {
        source: "_suite.yaml",
        revision: "a".repeat(64),
        criteria: [
          { id: "heading", text: "A heading is visible" },
          { id: "title", text: "Title matches" },
        ],
        flows: [{ flow: "flow", covers: ["heading"] }],
      },
      covers: ["heading"],
      traceability: { caseId: "heading-check" },
    };
    deps.prepare = async () => ({ ...prepared, verifyRevision: async () => null });
    const error: unknown = await createJobExecution(deps)(job, new AbortController().signal).catch(
      (cause: unknown) => cause
    );
    expect(error).toBeInstanceOf(JobExecutionError);
    if (!(error instanceof JobExecutionError))
      throw new Error("Expected revision preflight failure");
    await queue.finish(job, error.outcome);
    const attempts = await new PgQueries(db, job.projectId).reportAttempts(job.batchId, true);
    const report = buildCtrfReport(selectReportAttempts(attempts, job.batchId, true), {
      id: job.batchId,
    });
    expect(report.results.tests).toMatchObject([
      {
        testId: "case:project:heading-check",
        status: "pending",
        extra: { openQa: { rawVerdict: retries ? null : "error", startedAt: null } },
        ...(retries && {
          retryAttempts: [{ status: "pending", extra: { openQa: { rawVerdict: "error" } } }],
        }),
      },
    ]);
    expect(report.extra.openQa.acceptance[0].criteria).toMatchObject([
      { id: "heading", status: "unexecuted" },
      { id: "title", status: "uncovered" },
    ]);
  }
);
function assembly(): WorkerExecution {
  return {
    queue,
    objects: new MemoryEventObjects(),
    resolveResource: async () => ({}),
    credentials: () => ({ resolve: async () => ({ mode: "inherit-login" }) }),
    prepare: async () => ({
      plan,
      verifyRevision: async () => "a".repeat(40),
      options: {
        root,
        target: { url: "https://example.test" },
        brief: { qaMd: "Fixture", personas: {} },
        placement: "e2b",
        executor: new FakeExecutor(),
        connectStage: () => new FakeStage(undefined, [{ passed: true, evidence: {} }]),
        runtime: new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]),
        reviewer: {
          evaluate: async (evidence) => ({
            status: "completed",
            reason: "Checked",
            findings: [],
            checks: evidence.steps.flatMap(({ evidence: step }) =>
              (["do", "evidence", "wait", "scope", "other"] as const).map((item) => ({
                item,
                actor: step.actor,
                step: step.step,
                status: "pass" as const,
                reason: "Fixture",
                eventSeqs: [],
                shots: [],
              }))
            ),
          }),
        },
        replay: "off",
        replayCache: {
          latest: async () => undefined,
          history: async () => [],
          append: async () => {
            throw new Error("Unexpected cache write");
          },
        },
        hooks: { run: async () => {} },
      },
    }),
    publish: async () => {},
  };
}

it("rejects provider version drift before revision checks, credentials, or provisioning", async () => {
  const deps = assembly();
  const prepared = await deps.prepare(job, new AbortController().signal);
  const executor = vi.spyOn(prepared.options.executor, "provision");
  const verifyRevision = vi.fn(prepared.verifyRevision);
  const credentials = vi.fn(deps.credentials);
  const execute = createJobExecution({
    ...deps,
    credentials,
    prepare: async () => ({
      ...prepared,
      verifyRevision,
      plan: {
        ...prepared.plan,
        providers: [{ kind: "surface", id: "web", provider: "open-qa", version: "9.0.0" }],
      },
    }),
  });
  await expect(execute(job, new AbortController().signal)).rejects.toMatchObject({
    cause: expect.objectContaining({
      message: "Missing compatible provider open-qa@9.0.0 for surface web",
    }),
  });
  expect(verifyRevision).not.toHaveBeenCalled();
  expect(credentials).not.toHaveBeenCalled();
  expect(executor).not.toHaveBeenCalled();
});

it.each([undefined, true])(
  "loads a worker root manifest only with prepare opt-in=%s",
  async (optIn) => {
    await mkdir(join(root, "hooks"));
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    await writeFile(
      join(root, "hooks/registry.json"),
      JSON.stringify({
        module: "./registry.ts",
        exportName: "createRegistry",
        hooks: ["fixture.seed"],
      })
    );
    await writeFile(
      join(root, "hooks/registry.ts"),
      `export function createRegistry({ env }) {
      env.FACTORY_LOADED = "yes";
      return { names: () => ["fixture.seed"], get: () => async () => ({}), services: {} };
    }`
    );
    const deps = assembly();
    const prepared = await deps.prepare(job, new AbortController().signal);
    const env: NodeJS.ProcessEnv = {};
    deps.prepare = async () => ({
      ...prepared,
      plan: {
        ...prepared.plan,
        hooks: { ...prepared.plan.hooks, setup: [{ hook: "fixture.seed" }] },
      },
      options: { ...prepared.options, hooks: undefined, allowConsumerHooks: optIn, env },
    });
    const result = await createJobExecution(deps)(job, new AbortController().signal);
    expect(result.verdict).toBe(optIn ? "passed" : "error");
    expect(env.FACTORY_LOADED).toBe(optIn ? "yes" : undefined);
  }
);

it.each(["prepare", "engine", "publish", "cancel"] as const)(
  "K338 releases stopped stages and accounts when %s throws",
  async (failure) => {
    const deps = assembly();
    const prepared = await deps.prepare(job, new AbortController().signal);
    const fake = prepared.options.executor as FakeExecutor;
    const objects = deps.objects as MemoryEventObjects;
    await importResources(db, "project", [
      {
        id: "account",
        kind: "app-user",
        canonicalId: "account",
        secretRef: "projects/fake/secrets/account/versions/1",
      },
    ]);
    prepared.plan = { ...prepared.plan, lease: "account" };
    deps.prepare = async () => {
      if (failure === "prepare") throw new Error("Fake preparation failure");
      return prepared;
    };
    objects.afterPut = async () => {
      if (failure === "engine" && fake.handles[0]?.disposed)
        throw new Error("Fake final event failure");
    };
    let executionSignal: AbortSignal;
    deps.publish = async () => {
      if (failure === "cancel") {
        await db.pool.query("UPDATE qa.jobs SET state='cancel-requested' WHERE id='job'");
        if (!executionSignal.aborted)
          await new Promise<void>((resolve) =>
            executionSignal.addEventListener("abort", () => resolve(), { once: true })
          );
        executionSignal.throwIfAborted();
      }
      throw new Error("Fake publication failure");
    };
    if (failure === "cancel")
      await db.pool.query(
        "UPDATE qa.server_submissions SET response=jsonb_set(response,'{request,retries}','1')"
      );
    await db.pool.query("UPDATE qa.jobs SET state='queued',owner=NULL,lease_until=NULL");
    await db.pool.query("UPDATE qa.worker_slots SET project_id=NULL,job_id=NULL");
    const run = createJobExecution(deps);
    const execute = vi.fn((claim: JobClaim, signal: AbortSignal) => {
      executionSignal = signal;
      return run(claim, signal);
    });
    const worker = startQaWorker({
      queue,
      execute,
      concurrency: 1,
      pollMs: 5,
      heartbeatMs: 5,
      stopAndRevoke: async () => {
        throw new Error("Recovery not configured");
      },
      prune: async () => {},
      onError: () => {},
    });
    try {
      await vi.waitFor(
        async () =>
          expect(
            (await db.pool.query("SELECT state FROM qa.jobs WHERE id='job'")).rows[0].state
          ).toBe("done"),
        { timeout: 10_000 }
      );
    } finally {
      await worker.stop();
    }
    expect(execute).toHaveBeenCalledOnce();
    await expect(execute.mock.results[0]!.value).rejects.toThrow();
    expect(
      (await db.pool.query("SELECT verdict FROM qa.runs WHERE id='run'")).rows[0].verdict
    ).toBe(failure === "cancel" ? "canceled" : "error");
    if (failure !== "prepare") expect(fake.handles[0]?.disposed).toBe(true);
    expect(
      (await db.pool.query("SELECT * FROM qa.worker_slots WHERE job_id IS NOT NULL")).rowCount
    ).toBe(0);
    expect((await db.pool.query("SELECT * FROM qa.lease_claims")).rowCount).toBe(0);
    expect(await queue.pendingCleanup()).toEqual([]);
    expect((await db.pool.query("SELECT * FROM qa.jobs WHERE retry_of IS NOT NULL")).rowCount).toBe(
      0
    );
  }
);
it.each([
  ["session", "events"],
  ["session", "result"],
  ["teardown", "events"],
  ["teardown", "result"],
  ["none", "events"],
  ["none", "result"],
] as const)(
  "K340 preserves %s cleanup evidence when final %s persistence fails",
  async (cleanup, persistence) => {
    const deps = assembly();
    const prepared = await deps.prepare(job, new AbortController().signal);
    const fake = prepared.options.executor as FakeExecutor;
    const runtime = prepared.options.runtime as ScriptedRuntime;
    const start = runtime.start.bind(runtime);
    const close = vi.fn(async () => {
      throw new Error("Fake session termination unconfirmed");
    });
    if (cleanup === "session")
      prepared.options.runtime = {
        id: runtime.id,
        start: async (...args: Parameters<typeof start>) => {
          const session = await start(...args);
          session.close = close;
          return session;
        },
      };
    const teardown = vi.fn(async () => {
      throw new Error("Fake teardown termination unconfirmed");
    });
    if (cleanup === "teardown") {
      prepared.plan = {
        ...prepared.plan,
        hooks: { ...prepared.plan.hooks, teardown: [{ hook: "workspace.reset" }] },
      };
      prepared.options.hooks = { run: teardown };
    }
    await importResources(db, "project", [
      {
        id: "account",
        kind: "app-user",
        canonicalId: "account",
        secretRef: "projects/fake/secrets/account/versions/1",
      },
    ]);
    prepared.plan = { ...prepared.plan, lease: "account" };
    deps.prepare = async () => prepared;
    const finalWrite = vi.fn(async () => {
      throw new Error("Fake final persistence failure");
    });
    if (persistence === "events")
      (deps.objects as MemoryEventObjects).afterPut = async () => {
        if (fake.handles[0]?.disposed) await finalWrite();
      };
    else vi.spyOn(PgRunStore.prototype, "finishRun").mockImplementation(finalWrite);
    const error: unknown = await createJobExecution(deps)(job, new AbortController().signal).catch(
      (error: unknown) => error
    );
    expect(error).toBeInstanceOf(JobExecutionError);
    if (!(error instanceof JobExecutionError)) throw new Error("Expected execution failure");
    expect(finalWrite).toHaveBeenCalled();
    expect(fake.handles[0]?.disposed).toBe(true);
    if (cleanup === "session") expect(close).toHaveBeenCalled();
    if (cleanup === "teardown") expect(teardown).toHaveBeenCalled();
    expect(runtime.sessions[0]?.closed).toBe(cleanup !== "session");
    await queue.finish(job, error.outcome);
    expect.soft(error.outcome.cleanupConfirmed).toBe(cleanup === "none");
    expect
      .soft(
        (await db.pool.query("SELECT * FROM qa.worker_slots WHERE job_id IS NOT NULL")).rowCount
      )
      .toBe(cleanup === "none" ? 0 : 1);
    expect
      .soft((await db.pool.query("SELECT * FROM qa.lease_claims")).rowCount)
      .toBe(cleanup === "none" ? 0 : 2);
    expect.soft(await queue.pendingCleanup()).toHaveLength(cleanup === "none" ? 0 : 1);
  }
);

async function expire() {
  await db.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
  await queue.expire();
}
function artifact(data: Uint8Array) {
  return {
    path: "report.html",
    bytes: data.byteLength,
    contentType: "text/html",
    sha256: sha256(data),
    objectKey: `open-qa-runs/project/batch/run/${sha256(data)}/report.html`,
  };
}
const scan = (data: Uint8Array) => ({
  status: "passed" as const,
  files: { "report.html": sha256(data) },
  findings: [],
});

it("C1 preserves the real E2bExecutor handle and remote artifact download in a worker", async () => {
  const stage = new FakeStage(undefined, [{ passed: true, evidence: {} }]);
  const downloads: string[] = [];
  const exports: unknown[] = [];
  const kill = vi.fn(async () => {});
  const methods: Record<string, keyof StageClient> = {
    "/redactions": "addRedactions",
    "/views": "openView",
    "/views/close": "closeView",
    "/actor/step": "setStep",
    "/expect": "expect",
    "/evidence": "captureEvidence",
    "/record/start": "recordStart",
    "/record/stop": "recordStop",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      expect(url.origin).toBe("https://fake-stage.invalid");
      if (url.pathname === "/events")
        return new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } }
        );
      if (url.pathname === "/health") return Response.json(await stage.health());
      const body: unknown = JSON.parse(String(init?.body));
      if (url.pathname === "/artifacts/flush") {
        exports.push(body);
        return Response.json({
          artifacts: [{ path: "manifest.json", bytes: 2, contentType: "application/json" }],
        });
      }
      if (url.pathname === "/redactions") return Response.json({ ok: true });
      if (url.pathname === "/evidence")
        return Response.json({
          views: [{ view: "visitor.web", text: "Hello", truncated: false, unavailable: false }],
        });
      const method = methods[url.pathname];
      if (!method) throw new Error(`Unexpected fake stage route: ${url.pathname}`);
      const action = (stage as StageClient)[method] as (request: unknown) => Promise<unknown>;
      return Response.json(await action.call(stage, body));
    })
  );
  const executor = new E2bExecutor({
    projectId: "project",
    batchId: "batch",
    imageTag: "a".repeat(20),
    budgetMs: 60000,
    health: async () => ({
      status: "ready",
      t: 0,
      capabilities: { surfaces: [], recording: [], levels: [] },
    }),
    client: {
      create: async () => ({
        id: "sandbox",
        endpoint: "https://fake-stage.invalid",
        start: async () => {},
        setTimeout: async () => {},
        kill,
        read: async (path) => {
          downloads.push(path);
          return new ReadableStream({
            start(c) {
              c.enqueue(Buffer.from("{}"));
              c.close();
            },
          });
        },
      }),
      async *list() {},
      kill,
    },
  });
  const deps = assembly();
  const prepare = deps.prepare;
  const connect = vi.fn((handle: Parameters<E2bExecutor["connectStage"]>[0]) =>
    executor.connectStage(handle)
  );
  deps.prepare = async (...args) => {
    const prepared = await prepare(...args);
    return { ...prepared, options: { ...prepared.options, executor, connectStage: connect } };
  };
  const result = await createJobExecution(deps)(job, new AbortController().signal);
  expect(
    result.verdict,
    JSON.stringify((await db.pool.query("SELECT reason FROM qa.runs")).rows)
  ).toBe("passed");
  expect(connect).toHaveReturned();
  expect(result.cleanupConfirmed).toBe(true);
  expect(exports).toContainEqual({ destination: { type: "directory", path: exportDirectory } });
  expect(downloads).toEqual([`${exportDirectory}/manifest.json`]);
  expect(await readFile(join(root, "runs", job.runId, "stage", "manifest.json"), "utf8")).toBe(
    "{}"
  );
  expect(kill).toHaveBeenCalledTimes(1);
});

it.each(["expiry", "epoch", "owner"])(
  "S1 rejects artifact writes with stale %s in the actual SQL transaction",
  async (stale) => {
    const catalog = new PgArtifactCatalog(db, "project", job);
    const data = Buffer.from("published");
    await catalog.recordScan(job.runId, scan(data));
    await catalog.commit(job.runId, [artifact(data)]);
    await db.pool.query(
      "UPDATE qa.runs SET verdict='passed',metadata=jsonb_set(metadata,'{recordKeep}','\"failed\"')"
    );
    if (stale === "expiry")
      await db.pool.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
    else if (stale === "epoch")
      await db.pool.query("UPDATE qa.jobs SET epoch=nextval('qa.jobs_epoch_seq')");
    else await db.pool.query("UPDATE qa.jobs SET owner='replacement-worker'");
    const before = (await db.pool.query("SELECT metadata FROM qa.runs")).rows[0].metadata;
    await expect
      .soft(catalog.recordScan(job.runId, scan(Buffer.from("late"))))
      .rejects.toThrow("Stale job");
    await expect.soft(catalog.commit(job.runId, [])).rejects.toThrow("Stale job");
    await expect.soft(catalog.clear(job.runId)).rejects.toThrow("Stale job");
    expect((await db.pool.query("SELECT metadata FROM qa.runs")).rows[0].metadata).toEqual(before);
    expect((await db.pool.query("SELECT * FROM qa.artifacts")).rowCount).toBe(1);
  }
);
it("S1 fences late worker uploads without replacing published catalog or scan receipts", async () => {
  const deps = assembly();
  const gcs = new FakeGcs();
  const catalog = new PgArtifactCatalog(db, "project", job);
  const artifacts = new GcsArtifactStore(gcs, "project", catalog);
  const previous = Buffer.from("previous report");
  const late = Buffer.from("late report");
  deps.publish = async () => {
    await catalog.recordScan(job.runId, scan(previous));
    await artifacts.put(
      job.runId,
      { path: "report.html", contentType: "text/html", bytes: previous.length },
      previous
    );
    await catalog.recordScan(job.runId, scan(late));
    gcs.afterWrite = expire;
    await artifacts.put(
      job.runId,
      { path: "report.html", contentType: "text/html", bytes: late.length },
      late
    );
  };
  await expect(createJobExecution(deps)(job, new AbortController().signal)).rejects.toMatchObject({
    cause: expect.objectContaining({ message: "Stale job owner or epoch" }),
  });
  expect(gcs.data.size).toBe(2);
  expect((await catalog.artifact(job.runId, "report.html"))?.sha256).toBe(sha256(previous));
  expect((await catalog.run(job.runId))?.publishedScanned).toEqual(scan(previous).files);
  await expect(queue.heartbeat(job)).rejects.toThrow("Stale job");
});

it("requires a token for queued artifact writes even if a publisher builds an unfenced catalog", async () => {
  const catalog = new PgArtifactCatalog(db, "project");
  await expect(catalog.recordScan(job.runId, scan(Buffer.from("report")))).rejects.toThrow(
    "Artifact job ownership required"
  );
  await expect(catalog.commit(job.runId, [])).rejects.toThrow("Artifact job ownership required");
  await expect(catalog.clear(job.runId)).rejects.toThrow("Artifact job ownership required");
});
it("passes the publisher a catalog bound to this job and rechecks expiry after a row-lock wait", async () => {
  const deps = assembly();
  let verified = false;
  deps.publish = async (_job, _root, _redactor, catalog) => {
    const data = Buffer.from("report");
    await catalog.recordScan(job.runId, scan(data));
    const blocker = await db.pool.connect();
    await blocker.query("BEGIN");
    await blocker.query("UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second'");
    const committing = catalog.commit(job.runId, [artifact(data)]);
    const denied = expect(committing).rejects.toThrow("Stale job");
    await blocker.query("COMMIT");
    blocker.release();
    await denied;
    verified = true;
  };
  await createJobExecution(deps)(job, new AbortController().signal);
  expect(verified).toBe(true);
  expect((await db.pool.query("SELECT * FROM qa.artifacts")).rowCount).toBe(0);
});
it.each([
  ["developer", "personal", false],
  ["developer", "team", false],
  ["schedule", "personal", false],
  ["developer", "personal", true],
] as const)(
  "assembles the real credential resolver for %s/%s (backend fails: %s)",
  async (trigger, modelAccess, fails) => {
    const { SecretManagerCredentialResolver } =
      await import("../adapters/secret-manager-credential-resolver");
    await db.pool.query("UPDATE qa.batches SET trigger=$1", [trigger]);
    job = { ...job, trigger, request: { ...job.request, modelAccess } };
    const deps = assembly();
    const personal = "projects/fake-cloud/secrets/qa-user-trusted-user-claude-code/versions/1";
    const team = "projects/fake-cloud/secrets/qa-team/versions/1";
    const token = "fake-credential-for-worker-test";
    const get = vi.fn(async () => ({
      userId: "trusted-user",
      runtime: "claude-code" as const,
      secretRef: personal,
      expiresAt: null,
    }));
    const access = vi.fn(async (ref: string) => {
      if (fails) throw new Error("fake-sensitive-provider-detail");
      return ref === personal ? JSON.stringify({ kind: "claude", token }) : token;
    });
    let shared: import("@corvo/qa-engine").SecretRedactor | undefined;
    deps.credentials = ({ projectId, ...identity }, redactor) => {
      expect(projectId).toBe("project");
      expect(identity.createdBy).toBe("trusted-user");
      expect(identity.requestedBy).toBe(trigger === "developer" ? "trusted-user" : undefined);
      shared = redactor;
      return new SecretManagerCredentialResolver({
        identity,
        redactor,
        credentials: { get },
        secrets: { access },
        secretProject: "fake-cloud",
        team: { secretRef: team, baseUrl: "https://litellm.example.test" },
      });
    };
    const prepare = deps.prepare;
    const scripted = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
    const start = vi.fn(scripted.start.bind(scripted));
    deps.prepare = async (...args) => {
      const prepared = await prepare(...args);
      return {
        ...prepared,
        options: { ...prepared.options, runtime: { id: "claude-code", start } },
      };
    };
    deps.publish = async (_job, _root, redactor) => {
      expect(redactor).toBe(shared);
      if (!fails) expect(redactor.contains(token)).toBe(true);
    };
    const outcome = await createJobExecution(deps)(job, new AbortController().signal);
    expect(access).toHaveBeenCalledWith(
      trigger === "developer" && modelAccess === "personal" ? personal : team
    );
    if (trigger === "developer" && modelAccess === "personal")
      expect(get).toHaveBeenCalledWith("trusted-user", "claude-code");
    else expect(get).not.toHaveBeenCalled();
    if (fails) {
      expect(start).not.toHaveBeenCalled();
      expect(outcome.verdict).toBe("error");
      expect(
        JSON.stringify((await db.pool.query("SELECT reason,metadata FROM qa.runs")).rows)
      ).not.toContain("fake-sensitive-provider-detail");
    } else {
      expect(start).toHaveBeenCalled();
      expect(start.mock.calls[0]![0].access).toMatchObject({ mode: "env" });
    }
  }
);

it.each(["env", "product-bug"] as const)(
  "keeps active %s classification routes after queue completion",
  async (category) => {
    const deps = assembly();
    const prepare = deps.prepare;
    const send = vi.fn(async () => {});
    const notifier = new ClassificationNotifier({ send }, "infra-owner");
    deps.prepare = async (...args) => {
      const prepared = await prepare(...args);
      if (category === "env")
        prepared.options.executor = {
          provision: async () => {
            throw new Error("synthetic provision failure");
          },
        };
      else
        prepared.options.connectStage = () =>
          new FakeStage(undefined, [{ passed: false, evidence: {} }]);
      return {
        ...prepared,
        options: {
          ...prepared.options,
          notifier,
          classificationOwners: { flowOwner: "flow-owner", areaOwner: "area-owner" },
          classifier: {
            classify: async () => ({
              category: "product-bug",
              confidence: 1,
              reason: "Fixture",
              source: "model",
            }),
          },
        },
      };
    };
    const outcome = await createJobExecution(deps)(job, new AbortController().signal);
    expect(send).not.toHaveBeenCalled();
    if (category === "product-bug")
      await new PgClassificationStore(db, "project").labelClassification("run", {
        category,
        reason: "Confirmed product defect",
        modifiedBy: "trusted-reviewer",
      });
    await queue.finish(job, outcome);
    if (!outcome.cleanupConfirmed) await queue.recover(job, async () => {});
    expect(send).toHaveBeenCalledTimes(category === "env" ? 1 : 2);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run",
        category,
        owner: category === "env" ? "infra-owner" : "area-owner",
        channel: "discord-qa",
      })
    );
    if (category === "product-bug")
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ channel: "pr-comment" }));
  }
);

it("documents best-effort env delivery when another live worker recovers cleanup", async () => {
  await new PgFlowStatus(db, "project").baseline([job.flow], "baseline-test");
  const deps = assembly();
  const prepare = deps.prepare;
  const send = vi.fn(async () => {});
  deps.prepare = async (...args) => {
    const prepared = await prepare(...args);
    return {
      ...prepared,
      options: {
        ...prepared.options,
        executor: {
          provision: async () => {
            throw new Error("Synthetic provision failure");
          },
        },
        notifier: new ClassificationNotifier({ send }, "infra-owner"),
      },
    };
  };
  const outcome = await createJobExecution(deps)(job, new AbortController().signal);
  expect(outcome.cleanupConfirmed).toBe(false);
  await queue.finish(job, outcome);
  const other = new PgJobQueue(db, ["project"]);
  await other.recover((await other.pendingCleanup())[0]!, async () => {});
  expect(await queue.pendingCleanup()).toEqual([]);
  expect(await new PgClassificationStore(db, "project").getClassification(job.runId)).toMatchObject(
    {
      classification: { category: "env" },
    }
  );
  expect(await new PgFlowStatus(db, "project").get(job.flow)).toMatchObject({ status: "active" });
  expect(send).not.toHaveBeenCalled();
});

it.each([0, 2])(
  "defers retry classification until the final decision and suppresses a third flaky chain (%s existing)",
  async (streak) => {
    const status = new PgFlowStatus(db, "project");
    await status.baseline(["flow"], "baseline-test");
    for (let n = 0; n < streak; n++)
      await status.record({
        flow: "flow",
        executionId: `earlier-${n}`,
        verdict: "passed",
        category: "flaky",
      });
    await db.pool.query(
      "UPDATE qa.server_submissions SET response=jsonb_set(response,'{request,retries}','1'::jsonb)"
    );
    const deps = assembly();
    const prepare = deps.prepare;
    const notify = vi.fn(async () => {});
    deps.prepare = async (...args) => {
      const prepared = await prepare(...args);
      return {
        ...prepared,
        plan: { ...prepared.plan, traceability: { caseId: "heading-check" } },
        options: {
          ...prepared.options,
          notifier: { notify },
          classificationOwners: { flowOwner: "owner", areaOwner: "area" },
          classifier: {
            classify: async () => ({
              category: "product-bug",
              confidence: 1,
              reason: "Fixture",
              source: "model",
            }),
          },
          connectStage: () =>
            new FakeStage(undefined, [{ passed: !!args[0].retryOf, evidence: {} }]),
        },
      };
    };
    const execute = createJobExecution(deps);
    const outcome = await execute(job, new AbortController().signal);
    await queue.finish(job, outcome);
    expect(notify).not.toHaveBeenCalled();
    const retry = (await queue.claim("retry-worker", 1))!;
    expect(retry.retryOf).toBe("run");
    await queue.start(retry);
    await queue.finish(retry, await execute(retry, new AbortController().signal));
    const attempts = await new PgQueries(db, job.projectId).reportAttempts(job.batchId, true);
    expect(attempts.find(({ run }) => run.id === job.runId)?.run.metadata).toMatchObject({
      failureClassification: {
        category: "flaky",
        taxonomy: { project: job.projectId, version: "neutral-v1" },
        flakiness: "observed",
      },
      resultTrace: { caseId: "case:project:heading-check", engineResult: { verdict: "failed" } },
    });
    const report = buildCtrfReport(attempts, { id: job.batchId });
    expect(report.results.tests).toMatchObject([
      {
        testId: "case:project:heading-check",
        executionId: "execution:run",
        attemptId: retry.runId,
        status: "passed",
        flaky: true,
        retryAttempts: [{ attemptId: job.runId, status: "failed" }],
      },
    ]);
    expect(notify).toHaveBeenCalledTimes(streak === 2 ? 0 : 1);
    if (!streak)
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          runs: [
            expect.objectContaining({
              runId: "run",
              classification: expect.objectContaining({ category: "flaky" }),
              flowOwner: "owner",
            }),
          ],
        })
      );
    expect(await status.get("flow")).toMatchObject({
      flakyStreak: streak + 1,
      status: streak === 2 ? "quarantined" : "active",
    });
  }
);

it("keeps later classified runs and committed cleanup when a classification delivery fails", async () => {
  await db.pool.query(
    "UPDATE qa.server_submissions SET response=jsonb_set(response,'{request,retries}','1'::jsonb)"
  );
  const deps = assembly();
  const prepare = deps.prepare;
  const notify = vi.fn(async () => {});
  notify.mockRejectedValueOnce(new Error("synthetic-private-transport"));
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {
    throw new Error("synthetic-log-error");
  });
  deps.prepare = async (...args) => {
    const prepared = await prepare(...args);
    return {
      ...prepared,
      options: {
        ...prepared.options,
        notifier: { notify },
        connectStage: () => new FakeStage(undefined, [{ passed: false, evidence: {} }]),
      },
    };
  };
  const execute = createJobExecution(deps);
  await queue.finish(job, await execute(job, new AbortController().signal));
  const retry = (await queue.claim("retry-worker", 1))!;
  await queue.start(retry);
  await queue.finish(retry, await execute(retry, new AbortController().signal));
  expect(notify).toHaveBeenCalledTimes(2);
  expect(warning).toHaveBeenCalledWith("QA classification notification failed");
  expect(
    (
      await db.pool.query(
        "SELECT count(*)::int AS n FROM qa.jobs WHERE state<>'done' OR cleaned_at IS NULL"
      )
    ).rows
  ).toEqual([{ n: 0 }]);
  expect(
    (await db.pool.query("SELECT count(*)::int AS n FROM qa.worker_slots WHERE job_id IS NOT NULL"))
      .rows
  ).toEqual([{ n: 0 }]);
});

it.each(["personal", "team"] as const)(
  "persists %s billing for actor and reviewer usage",
  async (modelAccess) => {
    job = { ...job, request: { ...job.request, modelAccess } };
    const deps = assembly();
    const prepared = await deps.prepare(job, new AbortController().signal);
    prepared.options.runtime = new ScriptedRuntime([
      [
        { kind: "usage", inputTokens: 10, outputTokens: 2, costUsd: 0.5 },
        { kind: "turn_end", reason: "done" },
      ],
    ]);
    const reviewer = prepared.options.reviewer!;
    prepared.options.reviewer = {
      evaluate: async (evidence, signal, onUsage) => {
        onUsage?.({ inputTokens: 5, outputTokens: 1, costUsd: 0.25 });
        return reviewer.evaluate(evidence, signal);
      },
    };
    deps.prepare = async () => prepared;
    await createJobExecution(deps)(job, new AbortController().signal);
    const stored = await new PgRunStore(db, job.projectId, deps.objects).getRun(job.runId);
    expect(stored?.result?.usage).toMatchObject({ inputTokens: 15, outputTokens: 3 });
    expect(stored?.result?.usage?.costUsd).toBe(modelAccess === "team" ? 0.75 : undefined);
  }
);

it("preserves budget reasons through deferred queue classification notifications", async () => {
  const deps = assembly();
  const prepared = await deps.prepare(job, new AbortController().signal);
  const send = vi.fn(async () => {});
  prepared.plan = { ...prepared.plan, budget: { actions: 1 } };
  prepared.options.runtime = new ScriptedRuntime([
    [
      { kind: "tool_call", id: "click", tool: "web_click", args: {} },
      { kind: "tool_call", id: "click", tool: "web_click", args: {} },
      { kind: "turn_end", reason: "done" },
    ],
  ]);
  prepared.options.notifier = new ClassificationNotifier({ send }, "infra-owner");
  deps.prepare = async () => prepared;
  const outcome = await createJobExecution(deps)(job, new AbortController().signal);
  expect(outcome.verdict).toBe("error");
  expect(send).not.toHaveBeenCalled();
  await queue.finish(job, outcome);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      category: "env",
      reason: "Run budget exhausted",
      owner: "infra-owner",
      channel: "discord-qa",
    })
  );
});
