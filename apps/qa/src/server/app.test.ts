import { buildResultTrace } from "../result-trace";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClassificationRegistry,
  replayCacheId,
  SecretRedactor,
  type ReplayCacheDraft,
} from "@corvo/qa-engine";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { QaDatabase, migrateQa } from "../db/database";
import { postgresFixture } from "../db/testing/postgres";
import { MemoryEventObjects } from "../db/testing/event-objects";
import { PgReplayCache } from "../adapters/pg-replay-cache";
import { PgClassificationStore } from "../adapters/pg-classification-store";
import { PgRunStore } from "../adapters/pg-run-store";
import { createQaServer, type QaServerOptions } from "./app";
import { ServerFailure } from "./errors";
import { PgServerRepository } from "./repository";
import { PgCredentialService } from "./credentials";
import type { AuthPolicy, Grants } from "./auth";

const fixture = await postgresFixture();
const db = fixture ? new QaDatabase(fixture.url, { max: 2 }) : undefined;
afterAll(async () => {
  await db?.close();
  await fixture?.cleanup();
});
let project: string;
let other: string;
let objects: MemoryEventObjects;
let redactor: SecretRedactor;
let app: ReturnType<typeof createQaServer>;
let secrets: Map<string, string>;
let failSecrets: boolean;
const sentinel = "fake-credential-sentinel-K54";
const workflow = "example/product/.github/workflows/qa.yml@refs/heads/main";
const submission = { flows: ["smoke"], target: "local", modelAccess: "team" };
const event = (seq: number): RunEvent => ({
  seq,
  t: seq,
  by: "system",
  kind: "run_phase",
  phase: "queued",
});
function newApp(overrides: Partial<QaServerOptions> = {}) {
  const grants: Grants = {
    [project]: ["read", "submit", "cancel", "credentials", "publish", "review"],
    [other]: ["read", "submit", "credentials"],
  };
  const verify = async (token: string) => {
    if (!["alice", "bob", "carol", "github", "wrong-repo", "scheduler"].includes(token))
      throw new Error(sentinel);
    return {
      iss: "https://fake.example.test",
      sub: token,
      exp: Date.now() / 1000 + 3600,
      email: `${token}@example.test`,
      email_verified: true,
      ...(token.includes("repo") || token === "github"
        ? {
            repository: token === "github" ? "example/product" : "attacker/product",
            workflow_ref: workflow,
            ref: "refs/heads/main",
          }
        : {}),
    };
  };
  const auth: AuthPolicy = {
    proxy: {
      verify,
      emailVerification: { "https://fake.example.test": { claim: "email_verified" } },
      users: {
        "alice@example.test": grants,
        "carol@example.test": grants,
        "bob@example.test": { [project]: ["read", "submit", "cancel", "credentials"] },
      },
    },
    github: {
      verify,
      workflows: { [workflow]: { [project]: ["submit", "read", "publish", "review"] } },
    },
    google: { verify, subjects: { scheduler: { [project]: ["submit", "read"] } } },
  };
  return createQaServer({
    auth,
    redactor,
    liveMaxMs: 25,
    livePollMs: 1,
    repository: (scope) => new PgServerRepository(db!, scope, objects, redactor),
    classifications: (scope) => new PgClassificationStore(db!, scope),
    replayCache: (scope) => new PgReplayCache(db!, scope, redactor),
    credentials: (scope) =>
      new PgCredentialService(db!, scope, "fake-cloud", {
        async addVersion(name, payload) {
          if (failSecrets) throw new Error(sentinel);
          secrets.set(name, payload);
          return `${name}/versions/1`;
        },
        async revoke(name) {
          if (failSecrets) throw new Error(sentinel);
          secrets.delete(name);
        },
      }),
    ...overrides,
  });
}
function request(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    user?: string;
    project?: string;
    key?: string;
    headers?: Record<string, string>;
  } = {}
) {
  const user = options.user ?? "alice";
  return app.request(`/projects/${options.project ?? project}${path}`, {
    method: options.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      "X-QA-Request": "1",
      ...(user === "github" || user === "wrong-repo" || user === "scheduler"
        ? { Authorization: `Bearer ${user}` }
        : { "CF-Access-JWT-Assertion": user }),
      "Idempotency-Key": options.key ?? "submit-1",
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}
async function submittedRun() {
  const response = await request("/batches", { method: "POST", body: submission });
  expect(response.status).toBe(200);
  const batch = await response.json();
  const result = await db!.pool.query<{ id: string }>(
    "SELECT id FROM qa.runs WHERE project_id=$1 AND batch_id=$2",
    [project, batch.id]
  );
  return { batch, runId: result.rows[0]!.id };
}

describe.skipIf(!fixture)("QA API PostgreSQL contract (disposable local database)", () => {
  beforeEach(async () => {
    await migrateQa(db!);
    project = randomUUID();
    other = randomUUID();
    objects = new MemoryEventObjects();
    redactor = new SecretRedactor();
    secrets = new Map();
    failSecrets = false;
    app = newApp();
  });
  it.each([undefined, "budget"] as const)(
    "returns scoped history excluding truncated runs (%s) and run/batch usage",
    async (errorReason) => {
      const { batch, runId } = await submittedRun();
      const usage = {
        inputTokens: 10,
        outputTokens: 2,
        actions: 3,
        minutes: 1,
        e2bMinutes: 1,
        costUsd: 0.5,
      };
      await new PgRunStore(db!, project, objects).finishRun(runId, {
        verdict: "error",
        finishedAt: Date.now(),
        ...(errorReason && { errorReason }),
        usage,
      });
      expect(await (await request("/usage?flow=smoke")).json()).toEqual({
        samples: errorReason ? [] : [usage],
      });
      expect(await (await request("/usage?flow=smoke", { project: other })).json()).toEqual({
        samples: [],
      });
      expect((await request("/usage?flow=smoke", { user: "unauthorized" })).status).toBe(401);
      expect((await request("/usage")).status).toBe(400);
      expect(await (await request(`/runs/${runId}`)).json()).toMatchObject({
        result: { verdict: "error", ...(errorReason && { errorReason }), usage },
      });
      expect(await (await request(`/batches/${batch.id}`)).json()).toMatchObject({ usage });
    }
  );
  it("audits human classifications, isolates projects and preserves labels against automatic writers", async () => {
    const { runId } = await submittedRun();
    const path = `/runs/${runId}/classification`;
    const patch = { category: "test-case", reason: "Spec intentionally changed" };
    expect((await request(path, { method: "PATCH", body: patch })).status).toBe(409);
    await new PgRunStore(db!, project, objects).finishRun(runId, {
      verdict: "failed",
      finishedAt: 3,
    });
    const predictions = new PgClassificationStore(db!, project);
    const original = {
      category: "product-bug" as const,
      source: "model" as const,
      confidence: 0.91,
      reason: "Heading removed",
    };
    await predictions.saveClassification(runId, original);
    const prediction = (await predictions.getClassification(runId))?.classification;
    expect(prediction).toMatchObject({ ...original, taxonomy: { project, version: "neutral-v1" } });
    for (const user of ["bob", "github", "scheduler"])
      expect((await request(path, { method: "PATCH", body: patch, user })).status).toBe(403);
    expect(
      (await request(path, { method: "PATCH", body: { ...patch, modifiedBy: "spoof" } })).status
    ).toBe(400);
    expect(
      (await request(path, { method: "PATCH", body: patch, headers: { "X-QA-Request": "" } }))
        .status
    ).toBe(403);
    expect((await request(path, { project: other })).status).toBe(404);
    const responses = await Promise.all([
      request(path, { method: "PATCH", body: patch }),
      request(path, {
        method: "PATCH",
        body: { category: "env", reason: "Confirmed setup outage" },
        user: "carol",
      }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    await predictions.saveClassification(runId, original);
    const record = await (await request(path)).json();
    expect(record.labels).toHaveLength(2);
    expect(record.classification.source).toBe("human");
    expect(record.labels.map((label: { predicted: unknown }) => label.predicted)).toEqual([
      prediction,
      prediction,
    ]);
    expect(record.labels[0].modifiedBy).not.toBe("spoof");
    expect(await new PgClassificationStore(db!, other).getClassification(runId)).toBeUndefined();
  });
  it("validates classification writes against the project and version of the request", async () => {
    const taxonomy = { project, version: "shipping-v2" };
    const foreign = { project: other, version: "dialog-v7" };
    const definitions = [
      [taxonomy, "delivery-gap"],
      [foreign, "reply-loop"],
    ] as const;
    const document = {
      projects: Object.fromEntries(
        definitions.map(([identity, category]) => [
          identity.project,
          {
            activeVersion: identity.version,
            versions: [
              {
                version: identity.version,
                categories: [{ id: category, description: "Synthetic scope" }],
              },
            ],
          },
        ])
      ),
    };
    const registry = createClassificationRegistry(document);
    const store = (scope: string) =>
      new PgClassificationStore(db!, scope, undefined, registry.forProject(scope));
    app = newApp({ classifications: store });
    const { runId } = await submittedRun();
    await new PgRunStore(db!, project, objects).finishRun(runId, {
      verdict: "failed",
      finishedAt: 3,
    });
    const path = `/runs/${runId}/classification`;
    const prediction = {
      category: "delivery-gap",
      source: "model" as const,
      reason: "Observed change",
      confidence: 0.9,
      taxonomy,
    };
    await expect(
      store(project).saveClassification(runId, { ...prediction, category: "reply-loop" })
    ).rejects.toThrow(/unknown/);
    await expect(
      store(project).saveClassification(runId, { ...prediction, taxonomy: foreign })
    ).rejects.toThrow(/version/);
    const directory = await mkdtemp(join(tmpdir(), "qa-pg-registry-"));
    try {
      const registryPath = join(directory, "registry.json");
      await writeFile(registryPath, JSON.stringify(document));
      vi.stubEnv("OPEN_QA_CLASSIFICATION_REGISTRY", registryPath);
      const defaults = new PgClassificationStore(db!, project);
      await expect(
        defaults.saveClassification(runId, { ...prediction, taxonomy: undefined, category: "env" })
      ).rejects.toThrow(/unknown/);
      await expect(
        new PgClassificationStore(db!, "missing-project").saveClassification(runId, prediction)
      ).rejects.toThrow(/no classification taxonomy/);
      await defaults.saveClassification(runId, { ...prediction, taxonomy: undefined });
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
    const patch = {
      category: "delivery-gap",
      reason: "Reviewed failure",
      origin: "harness",
      cause: "fixture-changed",
      taxonomy,
    };
    for (const body of [
      { ...patch, taxonomy: foreign },
      { ...patch, category: "reply-loop" },
      { ...patch, taxonomy: { ...taxonomy, version: "shipping-v1" } },
    ]) {
      expect((await request(path, { method: "PATCH", body })).status).toBe(400);
      expect((await store(project).getClassification(runId))?.labels).toEqual([]);
    }
    expect((await request(path, { method: "PATCH", body: patch })).status).toBe(200);
    await db!.transaction((client) =>
      client.query(
        "UPDATE qa.classification_labels SET details = details || $3::jsonb WHERE project_id=$1 AND run_id=$2",
        [project, runId, { extension: "ignored by this reader", category: "reply-loop" }]
      )
    );
    expect(await (await request(path)).json()).toMatchObject({
      classification: {
        category: patch.category,
        taxonomy,
        origin: "harness",
        cause: "fixture-changed",
      },
      labels: [{ category: patch.category, taxonomy, predicted: prediction }],
    });
    expect((await request(path, { project: other })).status).toBe(404);
    app = newApp({
      classifications: (scope) => new PgClassificationStore(db!, scope, undefined, null),
    });
    expect(await (await request(path)).json()).toMatchObject({
      classification: { category: patch.category, taxonomy },
    });
    expect((await request(path, { method: "PATCH", body: patch })).status).toBe(400);
  });
  it("restricts cache review to project-authorized humans and atomically approves once", async () => {
    const cache = new PgReplayCache(db!, project);
    const draft: ReplayCacheDraft = {
      schemaVersion: 1,
      key: {
        flowKey: "smoke",
        stepHash: "a".repeat(64),
        actor: "visitor",
        targetOriginHash: "c".repeat(64),
      },
      runId: "run-1",
      step: "open",
      createdAt: 1,
      commands: [
        {
          tool: "web_click",
          args: {},
          target: { layer: "semantic", role: "button", name: "Login" },
        },
      ],
      postconditions: [{ type: "web.url", matches: "/ready" }],
    };
    await cache.append(draft);
    const healed = await cache.append({
      ...draft,
      healedBy: createHash("sha256")
        .update(JSON.stringify(["https://fake.example.test", "alice"]))
        .digest("hex"),
      healing: { sourceVersion: 1, mode: "review" },
      approval: "pending",
    });
    const id = replayCacheId(healed);
    const path = `/cache/${id}/approve`;
    expect((await app.request(`/projects/${project}/cache/pending`)).status).toBe(401);
    for (const user of ["bob", "github", "scheduler"]) {
      expect((await request("/cache/pending", { user })).status).toBe(403);
      expect((await request(path, { method: "POST", user })).status).toBe(403);
    }
    expect((await request(path, { method: "POST", project: other })).status).toBe(403);
    expect((await request(path, { method: "POST", headers: { "X-QA-Request": "" } })).status).toBe(
      403
    );
    const pending = await request("/cache/pending");
    expect(pending.headers.get("Cache-Control")).toContain("no-store");
    expect(await pending.json()).toEqual([{ id, ...healed }]);
    expect((await request("/cache/invalid/approve", { method: "POST" })).status).toBe(400);
    expect((await request(path, { method: "POST", body: { approvedBy: "forged" } })).status).toBe(
      409
    );
    expect((await cache.latest(draft.key))?.version).toBe(1);
    const before = Date.now();
    const approved = await Promise.all([
      request(path, { method: "POST", user: "carol", body: { approvedBy: "forged" } }),
      request(path, { method: "POST", user: "carol" }),
    ]);
    expect(approved.map((response) => response.status).sort()).toEqual([200, 409]);
    const persisted = await new PgReplayCache(db!, project).latest(draft.key);
    expect(persisted).toMatchObject({
      version: 2,
      healedBy: healed.healedBy,
      approvedBy: createHash("sha256")
        .update(JSON.stringify(["https://fake.example.test", "carol"]))
        .digest("hex"),
    });
    expect(persisted?.approvedAt).toBeGreaterThanOrEqual(before);
    expect(persisted?.approvedAt).toBeLessThanOrEqual(Date.now());
    expect(await approved.find((response) => response.status === 200)?.json()).toEqual({
      id,
      approval: "approved",
      approvedBy: persisted?.approvedBy,
      approvedAt: persisted?.approvedAt,
    });
    expect(await cache.pending()).toEqual([]);
    expect(await new PgReplayCache(db!, other).latest(draft.key)).toBeUndefined();
  });
  it("restricts rejection to project reviewers, resolves it once and restores the old replay source", async () => {
    const cache = new PgReplayCache(db!, project);
    const draft: ReplayCacheDraft = {
      schemaVersion: 1,
      key: {
        flowKey: "reject.smoke",
        stepHash: "a".repeat(64),
        actor: "visitor",
        targetOriginHash: "c".repeat(64),
      },
      runId: "run-1",
      step: "login",
      createdAt: 1,
      commands: [{ tool: "web_reload", args: { view: "web" } }],
      postconditions: [{ type: "web.visible", text: "Ready" }],
    };
    await cache.append(draft);
    const pending = await cache.append({
      ...draft,
      healedBy: "fake-healer",
      healing: { sourceVersion: 1, mode: "review" },
      approval: "pending",
    });
    const path = `/cache/${replayCacheId(pending)}/reject`;
    for (const user of ["bob", "github", "scheduler"])
      expect((await request(path, { method: "POST", user })).status).toBe(403);
    expect((await request(path, { method: "POST", project: other })).status).toBe(403);
    expect((await request(path, { method: "POST", headers: { "X-QA-Request": "" } })).status).toBe(
      403
    );
    expect((await request("/cache/invalid/reject", { method: "POST" })).status).toBe(400);
    const responses = await Promise.all([
      request(path, { method: "POST", body: { rejectedBy: "forged" } }),
      request(path, { method: "POST" }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const rejected = (await cache.history(draft.key))[1];
    expect(rejected).toMatchObject({
      approval: "rejected",
      rejectedBy: createHash("sha256")
        .update(JSON.stringify(["https://fake.example.test", "alice"]))
        .digest("hex"),
      rejectedAt: expect.any(Number),
    });
    expect(await responses.find((response) => response.status === 200)?.json()).toEqual({
      id: replayCacheId(pending),
      approval: "rejected",
      rejectedBy: rejected.rejectedBy,
      rejectedAt: rejected.rejectedAt,
    });
    expect(await cache.pending()).toEqual([]);
    expect((await cache.latest(draft.key))?.version).toBe(1);
    expect(
      (await request(`/cache/${replayCacheId(pending)}/approve`, { method: "POST" })).status
    ).toBe(409);
    expect(
      (await cache.append({ ...draft, healing: { sourceVersion: 1, mode: "auto" } })).version
    ).toBe(3);
    expect((await request(path, { method: "POST" })).status).toBe(409);
    const next = await cache.append({
      ...draft,
      healedBy: "fake-healer",
      approval: "pending",
      healing: { sourceVersion: 3, mode: "review" },
    });
    const race = await Promise.all([
      request(`/cache/${replayCacheId(next)}/approve`, { method: "POST" }),
      request(`/cache/${replayCacheId(next)}/reject`, { method: "POST" }),
    ]);
    expect(race.map((response) => response.status).sort()).toEqual([200, 409]);
    const resolved = (await cache.history(draft.key)).at(-1);
    expect((await cache.latest(draft.key))?.version).toBe(
      resolved?.approval === "approved" ? 4 : 3
    );
    expect(await cache.pending()).toEqual([]);
  });
  it.each([undefined, "local", "[redacted]", "fake-approval-secret"])(
    "rejects unknown heal identities or private pending contents (%s) without promotion",
    async (value) => {
      const cache = new PgReplayCache(db!, project, redactor);
      const draft: ReplayCacheDraft = {
        schemaVersion: 1,
        key: {
          flowKey: "smoke",
          stepHash: "b".repeat(64),
          actor: "visitor",
          targetOriginHash: "c".repeat(64),
        },
        runId: "run-1",
        step: "open",
        createdAt: 1,
        commands: [],
        postconditions: [{ type: "web.visible", text: "Ready" }],
      };
      await cache.append(draft);
      const privateValue = value === "[redacted]" || value === "fake-approval-secret";
      const pending = await cache.append({
        ...draft,
        approval: "pending",
        healing: { sourceVersion: 1, mode: "review" },
        healedBy: privateValue ? "different-principal" : value,
        ...(privateValue && { postconditions: [{ type: "web.visible", text: value }] }),
      });
      redactor.add(["fake-approval-secret"]);
      const response = await request(`/cache/${replayCacheId(pending)}/approve`, {
        method: "POST",
      });
      expect(response.status).toBe(409);
      expect(await response.text()).not.toContain("fake-approval-secret");
      expect((await cache.latest(draft.key))?.version).toBe(1);
      expect((await cache.pending(draft.key))[0]).toEqual(pending);
    }
  );
  it("fails closed before reads, ignores forged identities, and separates grants/projects", async () => {
    expect((await app.request(`/projects/${project}/batches`)).status).toBe(401);
    expect(
      (
        await app.request(`/projects/${project}/batches`, {
          headers: { "X-User-Email": "alice@example.test" },
        })
      ).status
    ).toBe(401);
    expect((await request("/batches", { project: "forged" })).status).toBe(403);
    expect((await request("/batches", { headers: { "X-QA-Project": other } })).status).toBe(403);
    expect((await request("/leases", { user: "scheduler" })).status).toBe(200);
    expect((await request("/credentials", { user: "scheduler" })).status).toBe(403);
    expect(
      (await request("/publications/catalog", { method: "PUT", user: "bob", body: {} })).status
    ).toBe(403);
    const denied = await request("/batches", { user: sentinel });
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain(sentinel);
  });
  it("queues GitHub/Google requests only; pins the repo and requires team access", async () => {
    for (const user of ["github", "scheduler"])
      expect((await request("/batches", { method: "POST", body: submission, user })).status).toBe(
        200
      );
    expect(
      (await request("/batches", { method: "POST", body: submission, user: "wrong-repo" })).status
    ).toBe(401);
    expect(
      (
        await request("/batches", {
          method: "POST",
          body: { ...submission, modelAccess: "personal" },
          user: "github",
        })
      ).status
    ).toBe(400);
    const { rows } = await db!.pool.query("SELECT state FROM qa.jobs WHERE project_id=$1", [
      project,
    ]);
    expect(rows).toEqual([{ state: "queued" }, { state: "queued" }]);
    expect(
      (await db!.pool.query("SELECT * FROM qa.event_chunks WHERE project_id=$1", [project]))
        .rowCount
    ).toBe(0);
  });
  it("checks route permissions independently of reserved words in project IDs", async () => {
    for (const name of ["credentials", "publications", "cancel"]) {
      project = name;
      app = newApp();
      expect((await request("/batches", { user: "scheduler" })).status).toBe(200);
      expect((await request("/credentials", { user: "scheduler" })).status).toBe(403);
      expect(
        (await request("/publications/catalog", { method: "PUT", user: "bob", body: {} })).status
      ).toBe(403);
      expect((await request("/credentials", { method: "HEAD", user: "scheduler" })).status).toBe(
        403
      );
    }
  });
  it("recovers concurrent/lost submissions after restart and rejects changed replays", async () => {
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => request("/batches", { method: "POST", body: submission }))
    );
    const batches = await Promise.all(responses.map((r) => r.json()));
    expect(responses.map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(new Set(batches.map((b) => b.id)).size).toBe(1);
    app = newApp();
    expect(await (await request("/batches", { method: "POST", body: submission })).json()).toEqual(
      batches[0]
    );
    expect(
      (await request("/batches", { method: "POST", body: { ...submission, target: "prod" } }))
        .status
    ).toBe(409);
    expect(
      (await db!.pool.query("SELECT * FROM qa.jobs WHERE project_id=$1", [project])).rowCount
    ).toBe(1);
    expect((await request(`/batches/${batches[0].id}`, { project: other })).status).toBe(404);
    expect(
      (
        await request("/batches", {
          method: "POST",
          body: submission,
          headers: { "X-QA-Request": "" },
        })
      ).status
    ).toBe(403);
    expect(
      (await request("/batches", { method: "POST", body: { ...submission, unknown: true } })).status
    ).toBe(400);
  });
  it("preserves structural browser enums and masks free text in REST and SSE events", async () => {
    const { runId } = await submittedRun();
    const store = new PgRunStore(db!, project, objects);
    await store.appendChunk(runId, "chunk-1", [
      {
        seq: 1,
        t: 1,
        by: "conductor",
        kind: "view_opened",
        actor: "alice",
        view: "one",
        type: "page",
        url: "https://example.test/",
        isolation: "context",
      },
      {
        seq: 2,
        t: 2,
        by: "conductor",
        kind: "view_closed",
        view: "one",
        reason: "context_close_timeout",
      },
      { seq: 3, t: 3, by: "agent", kind: "agent_text", actor: "alice", text: "context" },
    ]);
    redactor.add(["context"]);
    for (const path of ["events", "live"]) {
      const response = await request(`/runs/${runId}/${path}`);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain('"isolation":"context"');
      expect(body).toContain('"reason":"context_close_timeout"');
      expect(body).toContain('"text":"[redacted]"');
    }
  });
  it("paginates committed events and resumes live via after or Last-Event-ID without gaps", async () => {
    const { runId } = await submittedRun();
    const store = new PgRunStore(db!, project, objects);
    await store.appendChunk(runId, "chunk-1", [event(1), event(2)]);
    await store.appendChunk(runId, "chunk-1", [event(1), event(2)]); // lost upload response
    await expect(
      store.appendChunk(runId, "chunk-1", [event(1), { ...event(2), t: 3 }])
    ).rejects.toThrow("content");
    expect(await (await request(`/runs/${runId}/events?after=0&limit=1`)).json()).toMatchObject({
      next: 1,
      events: [{ seq: 1 }],
    });
    const first = await (await request(`/runs/${runId}/live?after=0`)).text();
    expect(first).toContain("id: 1");
    expect(first).toContain("id: 2");
    await store.appendChunk(runId, "chunk-2", [event(3)]);
    const resumed = await (await request(`/runs/${runId}/live?after=2`)).text();
    expect(resumed).toContain("id: 3");
    expect(resumed).not.toContain("id: 2");
    const headerResume = await (
      await request(`/runs/${runId}/live`, { headers: { "Last-Event-ID": "2" } })
    ).text();
    expect(headerResume).toContain("id: 3");
    expect((await request(`/runs/${runId}/events?after=-1`)).status).toBe(400);
    expect((await request(`/runs/${runId}/live`, { project: other })).status).toBe(404);
  });
  it("allows only the owner to cancel/rerun and makes reruns idempotent", async () => {
    const { runId } = await submittedRun();
    for (const action of ["cancel", "rerun"])
      expect(
        (await request(`/runs/${runId}/${action}`, { method: "POST", user: "bob" })).status
      ).toBe(404);
    expect((await request(`/runs/${runId}/cancel`, { method: "POST" })).status).toBe(200);
    expect(
      (
        await db!.pool.query("SELECT state FROM qa.jobs WHERE project_id=$1 AND run_id=$2", [
          project,
          runId,
        ])
      ).rows[0].state
    ).toBe("cancel-requested");
    const rerun = await (await request(`/runs/${runId}/rerun`, { method: "POST" })).json();
    expect(await (await request(`/runs/${runId}/rerun`, { method: "POST" })).json()).toEqual(rerun);
  });
  it("caps live connections per principal across projects and frees slots on disconnect", async () => {
    const { runId } = await submittedRun();
    const another = await request("/batches", { method: "POST", project: other, body: submission });
    const otherBatch = await another.json();
    const otherRun = (
      await db!.pool.query("SELECT id FROM qa.runs WHERE project_id=$1 AND batch_id=$2", [
        other,
        otherBatch.id,
      ])
    ).rows[0].id;
    app = newApp({ liveMaxMs: 10000, liveConnectionsPerPrincipal: 2 });
    const first = await request(`/runs/${runId}/live`);
    const second = await request(`/runs/${otherRun}/live`, { project: other });
    const third = await request(`/runs/${runId}/live`);
    expect([first.status, second.status, third.status]).toEqual([200, 200, 429]);
    expect(third.headers.get("Retry-After")).toBe("1");
    const bob = await request(`/runs/${runId}/live`, { user: "bob" });
    expect(bob.status).toBe(200);
    await first.body!.cancel();
    const replacement = await request(`/runs/${runId}/live`);
    expect(replacement.status).toBe(200);
    await Promise.all([second.body!.cancel(), bob.body!.cancel(), replacement.body!.cancel()]);
  });
  it("strips private owners from old persisted DTOs, including idempotent replay and rerun", async () => {
    const { batch, runId } = await submittedRun();
    expect(batch).not.toHaveProperty("createdBy");
    const { rows } = await db!.pool.query(
      "SELECT created_by FROM qa.batches WHERE project_id=$1 AND id=$2",
      [project, batch.id]
    );
    expect(rows[0].created_by).toMatch(/^[a-f0-9]{64}$/);
    await db!.pool.query(
      "UPDATE qa.server_submissions SET response=response || jsonb_build_object('createdBy', principal_id) WHERE project_id=$1",
      [project]
    );
    for (const response of [
      await request(`/batches/${batch.id}`, { user: "bob" }),
      await request("/batches", { method: "POST", body: submission }),
      await request(`/runs/${runId}/rerun`, { method: "POST" }),
      await request("/batches", { user: "bob" }),
    ]) {
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("createdBy");
      expect(text).not.toContain(rows[0].created_by);
    }
  });
  it("logs only fixed categories and route templates for backend and identity failures", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      failSecrets = true;
      const input = {
        runtime: "pi",
        kind: "anthropic-key",
        token: `sk-ant-api03-${sentinel}`,
        expiresAt: null,
      };
      expect((await request("/credentials", { method: "POST", body: input })).status).toBe(503);
      expect(log.mock.calls.at(-1)?.[1]).toMatchObject({
        category: "secret-manager",
        route: "/projects/:projectId/credentials",
        projectId: project,
      });
      app = newApp({
        repository: () => {
          const error = new Error(sentinel);
          error.name = sentinel;
          throw error;
        },
      });
      expect((await request("/batches")).status).toBe(503);
      expect(log.mock.calls.at(-1)?.[1]).toMatchObject({
        category: "repository",
        projectId: project,
      });
      app = newApp({
        auth: {
          proxy: {
            verify: async () => {
              throw new ServerFailure("identity-keys");
            },
            users: {},
            emailVerification: {},
          },
        },
      });
      expect((await request(`/${sentinel}`, { user: sentinel })).status).toBe(401);
      expect(log.mock.calls.at(-1)?.[1]).toMatchObject({
        category: "identity-keys",
        route: "authentication",
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(sentinel);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/message|stack|token/);
    } finally {
      log.mockRestore();
    }
  });
  it("serializes credential changes with a two-connection pool and isolates owner/project/runtime", async () => {
    const input = {
      runtime: "pi",
      kind: "anthropic-key",
      token: `sk-ant-api03-${sentinel}`,
      expiresAt: null,
    };
    const connects = await Promise.all(
      Array.from({ length: 4 }, () => request("/credentials", { method: "POST", body: input }))
    );
    expect(connects.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const status = await request("/credentials");
    expect(await status.text()).toContain('"id":"pi"');
    for (const options of [{ user: "bob" }, { project: other }])
      expect(await (await request("/credentials", options)).json()).toMatchObject({
        credentials: [],
      });
    expect([...secrets.values()][0]).toContain(sentinel);
    await request("/credentials", { method: "POST", body: input, project: other });
    expect(secrets.size).toBe(2);
    expect((await request("/credentials/pi", { method: "DELETE" })).status).toBe(200);
    expect(secrets.size).toBe(1);
    expect(await (await request("/credentials", { project: other })).json()).toMatchObject({
      credentials: [{ id: "pi" }],
    });
    failSecrets = true;
    const failed = await request("/credentials/pi", { method: "DELETE", project: other });
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain(sentinel);
    expect(await (await request("/credentials", { project: other })).json()).toMatchObject({
      credentials: [],
    });
  });
  it("rejects short credentials without poisoning another user's response or the shared redactor", async () => {
    await submittedRun();
    const before = await (await request("/batches", { user: "bob" })).text();
    const add = vi.spyOn(redactor, "add");
    for (const token of ["a", "sk-ant-oat01-short", "invalid".repeat(10)]) {
      const rejected = await request("/credentials", {
        method: "POST",
        body: { runtime: "claude-code", kind: "claude", token, expiresAt: null },
      });
      expect(rejected.status).toBe(400);
      expect(await (await request("/batches", { user: "bob" })).text()).toBe(before);
    }
    expect(secrets.size).toBe(0);
    const connected = await request("/credentials", {
      method: "POST",
      body: {
        runtime: "claude-code",
        kind: "claude",
        token: `sk-ant-oat01-${sentinel}`,
        expiresAt: null,
      },
    });
    expect(connected.status).toBe(200);
    expect(add).not.toHaveBeenCalled();
    expect(await (await request("/batches", { user: "bob" })).text()).toBe(before);
  });
  it("treats expired credentials as invalid input before touching secret storage", async () => {
    expect(
      (
        await request("/credentials", {
          method: "POST",
          body: {
            runtime: "pi",
            kind: "openai-key",
            token: `sk-${sentinel}-test`,
            expiresAt: Date.now() - 1000,
          },
        })
      ).status
    ).toBe(400);
    expect(secrets.size).toBe(0);
  });
  it("persists explicit publications across restart, rejects stale/scope/secret data and preserves unknown", async () => {
    const document = {
      schemaVersion: 1,
      projectId: project,
      source: "worker",
      revision: "a".repeat(64),
      capturedAt: "2026-01-01T00:00:00Z",
      data: {
        flows: [{ id: "smoke", name: "Smoke", tags: [], revision: "b".repeat(64), prod: "never" }],
      },
    };
    expect(await (await request("/catalog")).json()).toMatchObject({ state: "not-recorded" });
    for (let i = 0; i < 2; i++)
      expect(
        (await request("/publications/catalog", { method: "PUT", body: document, user: "github" }))
          .status
      ).toBe(200);
    app = newApp();
    expect(await (await request("/catalog")).json()).toEqual({
      schemaVersion: 1,
      projectId: project,
      state: "recorded",
      publication: document,
    });
    for (const [kind, data] of [
      [
        "configuration",
        {
          targets: [
            { name: "local", origin: "http://localhost:3000", allow: [], prodSafeOnly: true },
          ],
          timeZone: "Asia/Taipei",
        },
      ],
      ["diagnostics", { target: "local", checks: [{ id: "database", status: "passed" }] }],
    ] as const) {
      const publication = { ...document, source: "cli", data };
      expect(
        (await request(`/publications/${kind}`, { method: "PUT", body: publication })).status
      ).toBe(200);
      app = newApp();
      expect(await (await request(`/${kind}`)).json()).toEqual({
        schemaVersion: 1,
        projectId: project,
        state: "recorded",
        publication,
      });
    }
    expect(await (await request("/targets")).json()).toEqual(
      await (await request("/configuration")).json()
    );
    expect(
      (
        await request("/publications/catalog", {
          method: "PUT",
          body: { ...document, capturedAt: "2026-01-01T00:00:00.001Z" },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await request("/publications/catalog", {
          method: "PUT",
          body: { ...document, projectId: other },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await request("/publications/catalog", {
          method: "PUT",
          body: { ...document, capturedAt: "2025-01-01T00:00:00.000Z" },
        })
      ).status
    ).toBe(409);
    redactor.add([sentinel]);
    expect(
      (
        await request("/publications/catalog", {
          method: "PUT",
          body: { ...document, data: { flows: [{ ...document.data.flows[0], name: sentinel }] } },
        })
      ).status
    ).toBe(503);
    await db!.pool.query("UPDATE qa.read_publications SET document=$2 WHERE project_id=$1", [
      project,
      { schemaVersion: 99, private: sentinel },
    ]);
    expect(await (await request("/catalog")).json()).toEqual({
      schemaVersion: 1,
      projectId: project,
      state: "unknown",
    });
    expect(await (await request("/catalog", { project: other })).json()).toMatchObject({
      state: "not-recorded",
    });
  });
  it("keeps GETs inert and uncached, with safe diagnostics/config/snapshot fallback", async () => {
    const { runId } = await submittedRun();
    await db!.pool.query("UPDATE qa.runs SET metadata=$3 WHERE project_id=$1 AND id=$2", [
      project,
      runId,
      { executionSnapshot: { schemaVersion: 99, secret: sentinel } },
    ]);
    for (const path of [
      "/batches",
      `/runs/${runId}`,
      `/runs/${runId}/events`,
      `/runs/${runId}/snapshot`,
      "/catalog",
      "/configuration",
      "/targets",
      "/diagnostics",
      "/leases",
      "/credentials",
    ]) {
      const response = await request(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
      expect(response.headers.get("Vary")).toContain("Authorization");
      expect(await response.text()).not.toContain(sentinel);
    }
    expect(await (await request(`/runs/${runId}/snapshot`)).json()).toMatchObject({
      state: "unknown",
    });
    expect(
      (await db!.pool.query("SELECT * FROM qa.jobs WHERE project_id=$1", [project])).rowCount
    ).toBe(1);
    expect(objects.data.size).toBe(0); // no doctor, runner or object write on GET
  });
  it("labels PNG downloads using the receipt for that capture, including legacy evidence", async () => {
    const { runId } = await submittedRun();
    const path = "stage/shots/fixture.png";
    const bytes = Buffer.from("fixture");
    const digest = createHash("sha256").update(bytes).digest("hex");
    await db!.pool.query(
      "INSERT INTO qa.artifacts(project_id,run_id,path,kind,object_key,bytes,sha256) VALUES($1,$2,$3,'shot',$4,$5,$6)",
      [project, runId, path, "fixture-png", bytes.length, digest]
    );
    objects.data.set("fixture-png", bytes);
    for (const shotMasked of [true, false, undefined]) {
      const trace = buildResultTrace({
        projectId: project,
        attemptId: runId,
        flow: "smoke",
        parameters: {},
      });
      trace.evidence = [{ path, actor: null, view: null, step: null, eventSeq: 1, shotMasked }];
      await db!.pool.query("UPDATE qa.runs SET metadata=$3 WHERE project_id=$1 AND id=$2", [
        project,
        runId,
        { resultTrace: trace, artifactScan: { status: "passed", files: { [path]: digest } } },
      ]);
      const response = await request(`/runs/${runId}/artifacts/${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Open-QA-Shot-Masked")).toBe(String(shotMasked === true));
      expect(response.headers.get("Content-Disposition")).toContain(
        shotMasked ? "fixture-mask-verified.png" : "fixture-mask-unverified.png"
      );
    }
  });
  it("serves only scanned, digest-matching, scoped artifacts with forced download", async () => {
    const { runId } = await submittedRun();
    const bytes = Buffer.from("safe artifact");
    const digest = createHash("sha256").update(bytes).digest("hex");
    await db!.pool.query(
      "INSERT INTO qa.artifacts(project_id,run_id,path,kind,object_key,bytes,sha256) VALUES($1,$2,$3,'report',$4,$5,$6)",
      [project, runId, "report.html", "fake-object", bytes.length, digest]
    );
    objects.data.set("fake-object", bytes);
    expect((await request(`/runs/${runId}/artifacts/report.html`)).status).toBe(503);
    await db!.pool.query("UPDATE qa.runs SET metadata=$3 WHERE project_id=$1 AND id=$2", [
      project,
      runId,
      { artifactScan: { status: "passed", files: { "report.html": digest } } },
    ]);
    const download = await request(`/runs/${runId}/artifacts/report.html`);
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toBe("attachment");
    expect(await download.text()).toBe("safe artifact");
    expect((await request(`/runs/${runId}/artifacts/report.html`, { project: other })).status).toBe(
      404
    );
    objects.data.set("fake-object", Buffer.from(sentinel));
    expect((await request(`/runs/${runId}/artifacts/report.html`)).status).toBe(503);
    expect((await request(`/runs/${runId}/artifacts/extra//path`)).status).toBe(400);
  });
});
