import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStoreContract, leasePoolContract } from "@corvo/qa-engine/testing";
import {
  SecretRedactor,
  replayCacheId,
  type CreateRun,
  type ReplayCacheDraft,
} from "@corvo/qa-engine";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { QaDatabase, migrateQa, migrationsFolder } from "./database";
import { postgresFixture } from "./testing/postgres";
import { PgRunStore } from "../adapters/pg-run-store";
import { PgReplayCache } from "../adapters/pg-replay-cache";
import { DbLeasePool, type DbLease } from "../adapters/db-lease-pool";
import { MemoryEventObjects } from "./testing/event-objects";
import { importResources } from "./resources";
import { PgQueries } from "./queries";
import { PgCredentialStore } from "./credentials";
import { PgServerRepository } from "../server/repository";
// Studio's Resources page reads these tables with its own SQL; this keeps that SQL on the
// real schema and on the same claims that DbLeasePool checks.
import { PgResourcesReader } from "../../../qa-studio/src/resources-db";

const fixture = await postgresFixture();
const integrationSuite = fixture
  ? "real PostgreSQL adapters"
  : "SKIP QA PostgreSQL integration: Docker unavailable or inaccessible";
const db = fixture ? new QaDatabase(fixture.url) : undefined;
afterAll(async () => {
  await db?.close();
  await fixture?.cleanup();
});
const event: RunEvent = { seq: 1, t: 1, by: "system", kind: "run_phase", phase: "queued" };
let project: string;
let objects: MemoryEventObjects;
let store: PgRunStore;
const spec = {
  runId: "r1",
  actor: "alice",
  resources: [],
  requests: [{ actor: "alice", kind: "account" }],
  timeoutMs: 0,
};
const resource = (id: string, canonicalId = id) => ({
  id,
  kind: "account",
  canonicalId,
  secretRef: `projects/qa/secrets/${canonicalId}/versions/latest`,
});
const pool = (owner: string = randomUUID()) =>
  new DbLeasePool(db!, project, owner, async () => ({ email: "fake@example.test" }));

describe.skipIf(!fixture)(integrationSuite, () => {
  beforeEach(async () => {
    project = randomUUID();
    objects = new MemoryEventObjects();
    await migrateQa(db!);
    store = new PgRunStore(db!, project, objects);
  });
  it("shows Studio every name of a leased account as held, the way the pool refuses it", async () => {
    await importResources(db!, project, [
      resource("main", "account1"),
      resource("alias", "account1"),
      resource("spare", "account2"),
    ]);
    const reader = new PgResourcesReader((text, values) => db!.pool.query(text, values));
    const claims = async () => {
      const { resources } = await reader.inventory(project);
      return Object.fromEntries(resources.map((item) => [item.id, item.claim]));
    };
    expect(await claims()).toEqual({ main: null, alias: null, spare: null });
    const lease = await pool().acquire({ ...spec, resources: ["main"], requests: [] });
    const held = {
      runId: "r1",
      state: "active",
      expired: false,
      actor: "alice",
      heldAs: "main",
      expiresAt: lease.expiresAt,
    };
    expect(await claims()).toEqual({ main: held, alias: held, spare: null });
    await expect(pool().acquire({ ...spec, resources: ["alias"], requests: [] })).rejects.toThrow(
      "leased"
    );
    // An expired lease keeps its claims until it is recovered, also after quarantine.
    await db!.pool.query("UPDATE qa.leases SET expires_at=now()-interval '1 minute' WHERE id=$1", [
      lease.id,
    ]);
    expect((await claims()).alias).toMatchObject({ state: "active", expired: true });
    expect(await pool().quarantineExpired()).toBe(1);
    expect(await claims()).toMatchObject({
      main: { state: "quarantined", expired: true },
      alias: { state: "quarantined", heldAs: "main", runId: "r1" },
      spare: null,
    });
    await pool().recover(lease.id, async () => {});
    expect(await claims()).toEqual({ main: null, alias: null, spare: null });
    // Two names of one account share a number, which is not the account's ID.
    const accounts = (await reader.inventory(project)).resources;
    expect(accounts.map((item) => [item.id, item.account])).toEqual([
      ["alias", 1],
      ["main", 1],
      ["spare", 2],
    ]);
    // The other project's inventory stays out.
    expect((await reader.inventory(randomUUID())).resources).toEqual([]);
  });

  it("totals recorded spend for Studio once per run", async () => {
    const usage = { inputTokens: 1, outputTokens: 1, actions: 10, minutes: 1.5 };
    const finish = async (id: string, startedAt: number, extra: object) => {
      await store.createRun({ id, flow: "f", startedAt });
      await store.finishRun(id, { verdict: "passed", finishedAt: startedAt + 1, ...extra });
    };
    await finish("metered", 1000, { usage: { ...usage, costUsd: 0.25 } });
    await finish("partial", 1001, {
      verdict: "error",
      usage: { ...usage, costUsd: 0.5, costUnknown: true },
      errorReason: "budget",
    });
    await finish("subscription", 1002, { usage });
    await finish("no-usage", 1003, {});
    await finish("old", 999, { usage: { ...usage, costUsd: 100 } });
    await store.createRun({ id: "unfinished", flow: "f", startedAt: 1004 });
    const reader = new PgResourcesReader((text, values) => db!.pool.query(text, values));
    expect(await reader.spend(project, 1000, [])).toEqual({
      shared: new Map(),
      elsewhere: {
        runs: 5,
        meteredUsd: 0.75,
        meteredRuns: 2,
        costUnknownRuns: 1,
        unmeteredRuns: 1,
        noUsageRuns: 2,
        stoppedAtBudget: 1,
        actions: 30,
        minutes: 4.5,
      },
    });
    // The local store has some of the runs too: each comes back once, by itself.
    const { elsewhere, shared } = await reader.spend(project, 1000, ["metered", "old", "here"]);
    expect(elsewhere).toMatchObject({ runs: 4, meteredUsd: 0.5, meteredRuns: 1 });
    const recorded = { measured: true, costUnknown: false, stoppedAtBudget: false };
    expect(shared).toEqual(
      new Map([
        ["metered", { ...recorded, costUsd: 0.25, actions: 10, minutes: 1.5 }],
        ["old", { ...recorded, costUsd: 100, actions: 10, minutes: 1.5 }],
      ])
    );
    expect(await reader.spend(randomUUID(), 1000, ["metered"])).toMatchObject({
      elsewhere: { runs: 0, meteredUsd: 0 },
      shared: new Map(),
    });
  });

  it("tells Studio a recorded cost of zero from a cost nobody recorded", async () => {
    const usage = { inputTokens: 1, outputTokens: 1, actions: 1, minutes: 1 };
    const ids = ["free", "unpriced", "unfinished", "open"];
    for (const id of ids) await store.createRun({ id, flow: "f", startedAt: 1000 });
    await store.finishRun("free", {
      verdict: "passed",
      finishedAt: 1001,
      usage: { ...usage, costUsd: 0 },
    });
    await store.finishRun("unpriced", { verdict: "passed", finishedAt: 1001, usage });
    // An unfinished run has only the column that adds up its events.
    await store.appendEvents("unfinished", [
      {
        seq: 1,
        t: 0,
        kind: "usage",
        by: "agent",
        actor: "alice",
        inputTokens: 2,
        outputTokens: 1,
        costUsd: 0.5,
      },
    ]);
    const reader = new PgResourcesReader((text, values) => db!.pool.query(text, values));
    const { shared } = await reader.spend(project, 1000, ids);
    expect(Object.fromEntries([...shared].map(([id, run]) => [id, run.costUsd]))).toEqual({
      free: 0,
      unpriced: null,
      unfinished: 0.5,
      open: null,
    });
    expect((await reader.spend(project, 1000, [])).elsewhere).toMatchObject({
      runs: 4,
      meteredUsd: 0.5,
      meteredRuns: 2,
      unmeteredRuns: 1,
      noUsageRuns: 1,
    });
  });

  it("shows Studio a run that waits for a shared account until it gets an answer", async () => {
    const reader = new PgResourcesReader((text, values) => db!.pool.query(text, values));
    const waiting = async (id = project) => (await reader.waiting(id, [])).runs;
    const phase = (seq: number, name: "leasing" | "setup") =>
      ({ seq, t: seq * 10, kind: "run_phase", phase: name, by: "conductor" }) as const;
    const resources = [
      { actor: "alice", kind: "app-user", count: 2, step: "sign_in" },
      { actor: "$flow", kind: "named", count: 1, resource: "main" },
    ];
    const requested: RunEvent = {
      seq: 2,
      t: 20,
      kind: "lease_requested",
      by: "conductor",
      resources,
    };
    const start = async (id: string) => {
      await store.createRun({ id, flow: `flow ${id}`, startedAt: 5000 });
      await store.appendEvents(id, [phase(1, "leasing"), requested]);
    };
    await store.createRun({ id: "early", flow: "flow early", startedAt: 4000 });
    await store.appendEvents("early", [phase(1, "leasing")]);
    await start("w1");
    expect(await waiting()).toEqual([
      { id: "w1", flow: "flow w1", since: 5020, requested: resources },
      { id: "early", flow: "flow early", since: 4010, requested: null },
    ]);
    expect(await waiting(randomUUID())).toEqual([]);
    // The protocol sets no length for a step ID, so a long one hides neither run.
    const long = "s".repeat(257);
    await store.createRun({ id: "long", flow: "flow long", startedAt: 3000 });
    await store.appendEvents("long", [
      phase(1, "leasing"),
      { ...requested, resources: [{ ...resources[0]!, step: long }] },
    ]);
    const both = await reader.waiting(project, []);
    expect(both.unread).toBe(0);
    expect(both.runs.map((run) => [run.id, run.requested?.[0]?.step])).toEqual([
      ["w1", "sign_in"],
      ["early", undefined],
      ["long", long],
    ]);
    await store.finishRun("long", { verdict: "error", finishedAt: 6000 });
    await store.appendEvents("early", [phase(2, "setup")]);
    await store.appendEvents("w1", [
      {
        seq: 3,
        t: 30,
        kind: "lease_acquired",
        by: "conductor",
        leaseId: "lease-1",
        resources: [{ actor: "alice", kind: "app-user", resource: "main" }],
      },
    ]);
    expect(await waiting()).toEqual([]);
    for (const id of ["failed", "finished", "lost"]) await start(id);
    expect((await waiting()).map((run) => run.id).sort()).toEqual(["failed", "finished", "lost"]);
    await store.appendEvents("failed", [
      { seq: 3, t: 30, kind: "lease_failed", by: "conductor", reason: "timeout" },
    ]);
    await store.finishRun("finished", { verdict: "error", finishedAt: 6000 });
    // The queue ends the run of a lost worker with its verdict alone.
    await db!.pool.query(
      "UPDATE qa.runs SET verdict='error',phase='finished' WHERE project_id=$1 AND id='lost'",
      [project]
    );
    // A local copy of any of these can be behind: w1 has its lease and no verdict yet.
    const { runs, more, known } = await reader.waiting(project, ["w1", "failed", "lost", "here"]);
    expect({ runs, more, known: [...known].sort() }).toEqual({
      runs: [],
      more: 0,
      known: ["failed", "lost", "w1"],
    });
    const { rows } = await db!.pool.query<{ lease_wait: unknown }>(
      "SELECT lease_wait FROM qa.runs WHERE project_id=$1 AND id IN ('failed','finished','w1')",
      [project]
    );
    expect(rows.map((row) => row.lease_wait)).toEqual([null, null, null]);
  });

  it("persists measured usage, returns the latest five and sums batch costs without double counting", async () => {
    await db!.pool.query(
      "INSERT INTO qa.batches(project_id,id,trigger) VALUES($1,'cost-batch','developer')",
      [project]
    );
    for (let index = 0; index < 7; index++) {
      const id = `cost-${index}`;
      await store.createRun({ id, flow: "cost-flow", startedAt: index });
      await db!.pool.query(
        "UPDATE qa.runs SET batch_id='cost-batch' WHERE project_id=$1 AND id=$2",
        [project, id]
      );
      await store.appendEvents(id, [
        {
          seq: 1,
          t: 0,
          kind: "usage",
          by: "agent",
          actor: "alice",
          inputTokens: 2,
          outputTokens: 1,
          costUsd: 0.5,
        },
      ]);
      await store.finishRun(id, {
        verdict: "error",
        ...(index >= 5 ? { errorReason: "budget" as const } : {}),
        finishedAt: index + 1,
        usage: {
          inputTokens: index,
          outputTokens: 2,
          actions: 3,
          minutes: 1,
          e2bMinutes: 0.5,
          costUsd: 0.5,
        },
      });
    }
    const query = new PgQueries(db!, project);
    expect((await query.recentUsage("cost-flow")).map((usage) => usage.inputTokens)).toEqual([
      4, 3, 2, 1, 0,
    ]);
    expect(await query.batchUsage("cost-batch")).toMatchObject({
      inputTokens: 21,
      outputTokens: 14,
      actions: 21,
      minutes: 7,
      e2bMinutes: 3.5,
      costUsd: 3.5,
    });
    expect(await store.getRun("cost-6")).toMatchObject({
      result: { errorReason: "budget", usage: { costUsd: 0.5 } },
    });
    const costs = await db!.pool.query(
      "SELECT sum(cost_usd) AS total FROM qa.runs WHERE project_id=$1",
      [project]
    );
    expect(Number(costs.rows[0].total)).toBe(3.5);
    expect(await new PgQueries(db!, `${project}-other`).recentUsage("cost-flow")).toEqual([]);
    await store.createRun({ id: "subscription", flow: "subscription", startedAt: 100 });
    await store.finishRun("subscription", {
      verdict: "passed",
      finishedAt: 101,
      usage: { inputTokens: 1, outputTokens: 2, actions: 1, minutes: 1, e2bMinutes: 0 },
    });
    expect((await store.recentUsage("subscription"))[0]).not.toHaveProperty("costUsd");
  });
  it("includes unfinished and legacy costs, exposes missing prices and rounds public dollars", async () => {
    await db!.pool.query(
      "INSERT INTO qa.batches(project_id,id,trigger) VALUES($1,'mixed-cost','developer'),($1,'subscription-cost','developer')",
      [project]
    );
    const usage = { inputTokens: 1, outputTokens: 2, actions: 1, minutes: 1 };
    for (const [id, cost] of [
      ["unfinished", 0.4],
      ["legacy", 0.5],
      ["legacy-unknown", undefined],
      ["metered-zero", 0],
      ["metered", 1.1 + 0.8],
      ["partial", 0.2],
      ["subscription", undefined],
    ] as const) {
      await store.createRun({ id, flow: id, startedAt: 1 });
      await db!.pool.query(
        "UPDATE qa.runs SET batch_id='mixed-cost' WHERE project_id=$1 AND id=$2",
        [project, id]
      );
      if (cost !== undefined)
        await store.appendEvents(id, [
          {
            seq: 1,
            t: 1,
            kind: "usage",
            by: "agent",
            actor: "alice",
            inputTokens: 1,
            outputTokens: 2,
            costUsd: cost,
          },
        ]);
      if (id !== "unfinished")
        await store.finishRun(id, {
          verdict: "passed",
          finishedAt: 2,
          ...(id === "legacy" || id === "legacy-unknown"
            ? {}
            : {
                usage: {
                  ...usage,
                  ...(id === "partial" && { costUnknown: true }),
                  ...(cost === undefined ? {} : { costUsd: cost }),
                },
              }),
        });
    }
    const query = new PgQueries(db!, project);
    expect(await query.batchUsage("mixed-cost")).toMatchObject({
      costUsd: 3,
      costUnknown: true,
      costUnavailableRuns: 3,
      inputTokens: 4,
    });
    expect(await query.batchUsage("mixed-cost")).not.toHaveProperty("e2bMinutes");
    expect((await store.recentUsage("subscription"))[0]).not.toHaveProperty("e2bMinutes");
    const repository = new PgServerRepository(db!, project, objects, new SecretRedactor());
    expect(await repository.run("partial")).toMatchObject({
      result: { usage: { costUsd: 0.2, costUnknown: true }, costStatus: "unavailable" },
    });
    expect(await repository.run("metered")).toMatchObject({
      result: { usage: { costUsd: 1.9 }, costStatus: "recorded" },
    });
    expect(await repository.run("subscription")).toMatchObject({
      result: { costStatus: "unavailable" },
    });
    const legacy = await repository.run("legacy");
    expect(legacy).toMatchObject({ result: { costStatus: "recorded" } });
    expect(legacy!.result).not.toHaveProperty("usage");
    const unknown = await repository.run("legacy-unknown");
    expect(unknown).toMatchObject({ result: { costStatus: "unavailable" } });
    expect(unknown!.result).not.toHaveProperty("usage");
    expect(await repository.run("metered-zero")).toMatchObject({
      result: { costStatus: "recorded", usage: { costUsd: 0 } },
    });
    expect((await query.recentUsage("metered"))[0]!.costUsd).toBe(1.9);
    expect(await repository.events("metered", 0, 10)).toMatchObject([
      { kind: "usage", costUsd: 1.9 },
    ]);
    expect(await store.readEvents("metered", 0, 10)).toMatchObject([
      { kind: "usage", costUsd: 1.1 + 0.8 },
    ]);
    await db!.pool.query(
      "UPDATE qa.runs SET batch_id='subscription-cost' WHERE project_id=$1 AND id='subscription'",
      [project]
    );
    const subscription = await query.batchUsage("subscription-cost");
    expect(subscription.costUnavailableRuns).toBe(1);
    expect(subscription).not.toHaveProperty("costUsd");
  });
  it("stores findings atomically, fences writes and isolates projects", async () => {
    await store.createRun({ id: "review", flow: "fake", startedAt: 0 });
    const finding = {
      actor: "visitor",
      step: "load",
      category: "other" as const,
      severity: "high" as const,
      description: "Missing loading feedback",
      eventSeqs: [2],
      shots: ["shots/load.png"],
    };
    await store.finishRun("review", { verdict: "passed", finishedAt: 10, findings: [finding] });
    expect(await store.readFindings("review")).toEqual([finding]);
    expect(await new PgRunStore(db!, `${project}-other`, objects).readFindings("review")).toEqual(
      []
    );
    await expect(
      store.finishRun("review", { verdict: "failed", finishedAt: 11, findings: [finding] })
    ).rejects.toThrow();
    expect(await store.readFindings("review")).toEqual([finding]);
    await store.createRun({ id: "invalid-review", flow: "fake", startedAt: 0 });
    await expect(
      store.finishRun("invalid-review", {
        verdict: "passed",
        finishedAt: 10,
        findings: [{ ...finding, description: "invalid\0text" }],
      })
    ).rejects.toThrow();
    expect(await store.readFindings("invalid-review")).toEqual([]);
  });
  it("round-trips an unscoped finding with structured replay evidence", async () => {
    await store.createRun({ id: "unscoped", flow: "sample", startedAt: 0 });
    const finding = {
      title: "Guide missing",
      category: "content" as const,
      severity: "low" as const,
      description: "Broken link",
      expected: "Guide",
      reproductionSteps: ["Follow link"],
      fingerprint: "help-guide",
      replay: { view: "page", from: 10, to: 20 },
      eventSeqs: [1, 2],
      shots: [],
    };
    await store.finishRun("unscoped", { verdict: "passed", finishedAt: 100, findings: [finding] });
    expect(await store.readFindings("unscoped")).toEqual([finding]);
    expect(
      (await new PgQueries(db!, project).reportAttempts("unscoped", false))[0]?.findings
    ).toEqual([finding]);
  });
  it("stores findings across more than one reviewer batch", async () => {
    await store.createRun({ id: "batched-review", flow: "fake", startedAt: 0 });
    const findings = Array.from({ length: 33 }, (_, index) => ({
      actor: "visitor",
      step: `step-${index}`,
      category: "other" as const,
      severity: "low" as const,
      description: "Observed feedback",
      eventSeqs: [index + 1],
      shots: [],
    }));
    await store.finishRun("batched-review", { verdict: "passed", finishedAt: 10, findings });
    expect(await store.readFindings("batched-review")).toEqual(findings);
    expect(await store.getRun("batched-review")).toMatchObject({ result: { verdict: "passed" } });
  });
  it("round-trips credential references, expires and isolates runtime/user/project metadata", async () => {
    const credentials = new PgCredentialStore(db!, project, "fake-cloud");
    const link = {
      userId: "alice",
      runtime: "claude-code" as const,
      secretRef: "projects/fake-cloud/secrets/qa-user-alice-claude-code/versions/latest",
      expiresAt: 2000,
    };
    await credentials.put(link);
    expect(await credentials.get("alice", "claude-code")).toEqual(link);
    expect(await credentials.get("alice", "pi")).toBeUndefined();
    expect(await credentials.list("bob")).toEqual([]);
    const other = new PgCredentialStore(db!, `${project}-other`, "fake-cloud");
    expect(await other.list("alice")).toEqual([]);
    await other.remove("alice", "claude-code");
    expect(await credentials.list("alice")).toEqual([link]);
    await db!.pool.query(
      `UPDATE qa.credentials SET expires_at='1970-01-01T00:00:02.000999Z'::timestamptz
       WHERE project_id=$1 AND user_id=$2 AND provider=$3`,
      [project, "alice", "claude-code"]
    );
    expect(await credentials.get("alice", "claude-code")).toEqual(link);
    expect(await credentials.list("alice")).toEqual([link]);
    await credentials.put({
      ...link,
      secretRef: link.secretRef.replace("latest", "2"),
      expiresAt: null,
    });
    expect(await credentials.list("alice")).toEqual([
      { ...link, secretRef: link.secretRef.replace("latest", "2"), expiresAt: null },
    ]);
    await credentials.remove("alice", "claude-code");
    await credentials.remove("alice", "claude-code");
    expect(await credentials.list("alice")).toEqual([]);
  });
  it("passes RunStore and LeasePool contracts with separate connections", async () => {
    await runStoreContract(store, (id) => store.readEvents(id));
    await importResources(db!, project, [resource("account1")]);
    await leasePoolContract(pool(), { ...spec, resources: ["account1"], requests: [] });
  });
  it("appends replay versions across connections and isolates projects and targets", async () => {
    const otherDb = new QaDatabase(fixture!.url);
    try {
      const cache = new PgReplayCache(db!, project);
      const other = new PgReplayCache(otherDb, project);
      const draft: ReplayCacheDraft = {
        schemaVersion: 1,
        key: {
          flowKey: "fake.smoke",
          stepHash: "a".repeat(64),
          actor: "visitor",
          targetOriginHash: "c".repeat(64),
        },
        runId: "fake-run",
        step: "open",
        createdAt: 1,
        commands: [
          {
            tool: "web_fill",
            args: { value: "{{secrets.password}}" },
            target: { layer: "semantic", role: "textbox", name: "Password" },
          },
        ],
        postconditions: [{ type: "web.visible", text: "Ready" }],
      };
      await Promise.all([cache.append(draft), other.append(draft), cache.append(draft)]);
      expect((await cache.history(draft.key)).map((entry) => entry.version)).toEqual([1, 2, 3]);
      expect((await other.latest(draft.key))?.version).toBe(3);
      expect(await new PgReplayCache(db!, randomUUID()).history(draft.key)).toEqual([]);
      expect(await cache.history({ ...draft.key, persona: "other" })).toEqual([]);
      const otherTarget = { ...draft.key, targetOriginHash: "d".repeat(64) };
      expect(await cache.latest(otherTarget)).toBeUndefined();
      expect((await other.append({ ...draft, key: otherTarget })).version).toBe(1);
      expect((await cache.latest(draft.key))?.version).toBe(3);
      const pending = await other.append({
        ...draft,
        healing: { sourceVersion: 3, mode: "review" },
        approval: "pending",
      });
      expect((await cache.latest(draft.key))?.version).toBe(3);
      expect(await cache.pending(draft.key)).toEqual([pending]);
      expect(await new PgReplayCache(db!, randomUUID()).pending()).toEqual([]);
      await expect(cache.append(draft)).rejects.toThrow(/pending/);
      const approvals = await Promise.allSettled([
        cache.approve(replayCacheId(pending)),
        other.approve(replayCacheId(pending)),
      ]);
      expect(approvals.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect((await cache.latest(draft.key))?.version).toBe(4);
      expect(await other.pending()).toEqual([]);
      await expect(
        cache.append({ ...draft, healing: { sourceVersion: 3, mode: "auto" } })
      ).rejects.toThrow(/superseded/);
    } finally {
      await otherDb.close();
    }
  });
  it("serializes writers, rejects changed duplicate seq and supports explicit batch retries", async () => {
    await store.createRun({ id: "r1", flow: "smoke", startedAt: 0 });
    const otherDb = new QaDatabase(fixture!.url);
    try {
      const other = new PgRunStore(otherDb, project, objects);
      const results = await Promise.allSettled([
        store.appendEvents("r1", [event]),
        other.appendEvents("r1", [event]),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await store.appendChunk("r1", "retry-batch", [{ ...event, seq: 2 }]);
      await other.appendChunk("r1", "retry-batch", [{ ...event, seq: 2 }]);
      await expect(
        store.appendChunk("r1", "retry-batch", [{ ...event, seq: 2, t: 9 }])
      ).rejects.toThrow("content");
      await expect(store.appendEvents("r1", [{ ...event, seq: 2, t: 9 }])).rejects.toThrow(
        "sequence"
      );
      expect((await store.readEvents("r1")).map((e) => e.seq)).toEqual([1, 2]);
    } finally {
      await otherDb.close();
    }
  });
  it("keeps upload-before-commit crashes invisible, cleans orphans and fences delayed commits", async () => {
    await store.createRun({ id: "r1", flow: "smoke", startedAt: 0 });
    objects.afterPut = async () => {
      throw new Error("crash after upload");
    };
    await expect(store.appendChunk("r1", "crash", [event])).rejects.toThrow("crash");
    expect(await store.readEvents("r1")).toEqual([]);
    await db!.pool.query(
      "UPDATE qa.event_chunks SET created_at = clock_timestamp() - interval '2 days' WHERE project_id=$1",
      [project]
    );
    objects.afterPut = undefined;
    objects.failRemove = true;
    await expect(store.cleanOrphans(60_000)).rejects.toThrow("remove");
    expect(objects.data.size).toBe(1);
    objects.failRemove = false;
    expect(await store.cleanOrphans(60_000)).toBe(1);
    expect(objects.data.size).toBe(0);
    await expect(store.appendChunk("r1", "crash", [event])).rejects.toThrow("abandoned");
  });
  it("recovers a lost response, repairs indexes from committed immutable objects and rejects corruption", async () => {
    await store.createRun({ id: "r1", flow: "smoke", startedAt: 0 });
    await store.appendChunk("r1", "lost-response", [event]);
    await store.appendChunk("r1", "lost-response", [event]);
    expect(await store.cleanOrphans(60_000)).toBe(0);
    await db!.pool.query("DELETE FROM qa.events WHERE project_id=$1", [project]);
    await store.repairEventIndex("r1");
    expect(
      (await db!.pool.query("SELECT * FROM qa.events WHERE project_id=$1", [project])).rowCount
    ).toBe(1);
    const key = [...objects.data.keys()][0]!;
    objects.data.set(key, new Uint8Array([0]));
    await expect(store.readEvents("r1")).rejects.toThrow("integrity");
    await expect(store.repairEventIndex("r1")).rejects.toThrow("integrity");
  });
  it("allocates four resources to ten contenders with no partial holds or alias overlap", async () => {
    await importResources(
      db!,
      project,
      [1, 2, 3, 4].map((i) => resource(`a${i}`))
    );
    const pools = Array.from({ length: 10 }, () => pool());
    const results = await Promise.allSettled(
      pools.map((p, i) => p.acquire({ ...spec, runId: `r${i}`, timeoutMs: 1000 }))
    );
    const acquired = results.flatMap((r, i) =>
      r.status === "fulfilled" ? [{ lease: r.value, pool: pools[i]! }] : []
    );
    expect(acquired).toHaveLength(4);
    expect(new Set(acquired.map((a) => a.lease.allocations![0]!.resource)).size).toBe(4);
    await Promise.all(acquired.map((a) => a.pool.release(a.lease)));
    await importResources(db!, project, [resource("alias", "a1")]);
    const firstPool = pool();
    const first = await firstPool.acquire({ ...spec, resources: ["a1"], requests: [] });
    await expect(pool().acquire({ ...spec, resources: ["alias"], requests: [] })).rejects.toThrow(
      "lease-timeout"
    );
    await expect(
      pool().acquire({ ...spec, resources: ["a2", "alias"], requests: [] })
    ).rejects.toThrow("lease-timeout");
    const independentPool = pool();
    await independentPool.release(
      await independentPool.acquire({ ...spec, resources: ["a2"], requests: [] })
    );
    await firstPool.release(first);
  });
  it("quarantines expiry, rejects old owner operations and requires confirmed cleanup before reuse", async () => {
    await importResources(db!, project, [resource("a1")]);
    const owner = pool();
    const lease = await owner.acquire({ ...spec, ttlMs: 1000 });
    await store.createRun({ id: "r1", flow: "smoke", startedAt: 0 });
    const writer = await store.claimRun("r1", lease);
    await db!.pool.query(
      "UPDATE qa.leases SET expires_at=clock_timestamp()-interval '1 second' WHERE project_id=$1",
      [project]
    );
    await expect(owner.renew(lease, 1000)).rejects.toThrow("Stale");
    await expect(owner.release(lease)).rejects.toThrow("Stale");
    await expect(writer.finishRun("r1", { verdict: "passed", finishedAt: 1 })).rejects.toThrow(
      "Stale"
    );
    await expect(pool().acquire(spec)).rejects.toThrow("lease-timeout");
    expect(await owner.quarantineExpired()).toBe(1);
    expect(await pool().quarantinedCount()).toBe(1);
    expect(
      await new DbLeasePool(db!, `${project}-other`, "other", async () => ({})).quarantinedCount()
    ).toBe(0);
    expect(await owner.quarantineExpired()).toBe(0);
    expect(await pool().quarantinedCount()).toBe(1);
    await expect(
      owner.recover(lease.id, async () => {
        throw new Error("stage still alive");
      })
    ).rejects.toThrow("stage still alive");
    await expect(pool().acquire(spec)).rejects.toThrow("lease-timeout");
    await owner.recover(lease.id, async () => {});
    expect(await pool().quarantinedCount()).toBe(0);
    const nextPool = pool();
    const next = await nextPool.acquire(spec);
    expect(BigInt(next.epoch)).toBeGreaterThan(BigInt(lease.epoch));
    await expect(owner.release(lease)).rejects.toThrow("Stale");
    await nextPool.release(next);
    await nextPool.release(next);
  });
  it("isolates projects and never stores resolved credentials in metadata", async () => {
    await importResources(db!, project, [resource("a1")]);
    const owner = pool();
    const lease = await owner.acquire(spec);
    const queries = new PgQueries(db!, project);
    expect(JSON.stringify(await queries.listResources())).not.toContain("fake@example.test");
    const rows = await db!.pool.query(
      "SELECT row_to_json(l) AS value FROM qa.leases l WHERE project_id=$1",
      [project]
    );
    expect(JSON.stringify(rows.rows)).not.toContain("fake@example.test");
    await store.createRun({ id: "private", flow: "smoke", startedAt: 0 });
    expect(await new PgQueries(db!, "other-project").getRun("private")).toBeUndefined();
    await owner.release(lease);
  });
  it("checks expiry after a row-lock wait and serializes renewal against quarantine", async () => {
    await importResources(db!, project, [resource("a1")]);
    const owner = pool();
    const lease = await owner.acquire(spec);
    const blocker = await db!.pool.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM qa.leases WHERE project_id=$1 FOR UPDATE", [project]);
      const renewal = owner.renew(lease, 1000).catch((error) => error as Error);
      await blocker.query(
        "UPDATE qa.leases SET expires_at=clock_timestamp()+interval '50 milliseconds' WHERE project_id=$1",
        [project]
      );
      await delay(100);
      await blocker.query("COMMIT");
      expect(await renewal).toBeInstanceOf(Error);
      expect(await owner.quarantineExpired()).toBe(1);
      await expect(owner.renew(lease, 1000)).rejects.toThrow("Stale");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    await owner.recover(lease.id, async () => {});
    const next = await owner.acquire(spec);
    const renewed = await owner.renew(next, 60_000);
    expect(renewed.expiresAt).toBeGreaterThan(Date.now() + 30_000);
    expect(await owner.quarantineExpired()).toBe(0);
    await owner.release(renewed);
  });
  it("retains a crashed process's claims until confirmed recovery, rejecting its saved token", async () => {
    await importResources(db!, project, [resource("a1")]);
    const worker = fork(new URL("./testing/lease-worker.ts", import.meta.url), [], {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { PATH: process.env.PATH, QA_DATABASE_URL: fixture!.url, QA_PROJECT_ID: project },
    });
    let lease: DbLease;
    try {
      const received = once(worker, "message", { signal: AbortSignal.timeout(10_000) });
      const exited = once(worker, "exit").then(() => {
        throw new Error("Lease worker exited before acquisition");
      });
      [lease] = (await Promise.race([received, exited])) as [DbLease];
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, "exit");
        worker.kill("SIGKILL");
        await exited;
      }
    }
    const old = pool("crashed-worker");
    await store.createRun({ id: "r1", flow: "smoke", startedAt: 0 });
    const writer = await store.claimRun("r1", lease);
    await db!.pool.query(
      "UPDATE qa.leases SET expires_at=clock_timestamp()-interval '1 second' WHERE project_id=$1",
      [project]
    );
    await expect(old.renew(lease, 1000)).rejects.toThrow("Stale");
    await expect(old.release(lease)).rejects.toThrow("Stale");
    await expect(writer.heartbeat("r1")).rejects.toThrow("Stale");
    await expect(writer.finishRun("r1", { verdict: "passed", finishedAt: 1 })).rejects.toThrow(
      "Stale"
    );
    await expect(pool().acquire(spec)).rejects.toThrow("lease-timeout");
    await old.quarantineExpired();
    await old.recover(lease.id, async () => {});
    const nextPool = pool();
    const next = await nextPool.acquire(spec);
    const nextWriter = await store.claimRun("r1", next);
    await expect(writer.appendEvents("r1", [event])).rejects.toThrow("Stale");
    await expect(store.finishRun("r1", { verdict: "passed", finishedAt: 1 })).rejects.toThrow(
      "Stale"
    );
    await nextWriter.appendEvents("r1", [event]);
    await nextWriter.finishRun("r1", { verdict: "passed", finishedAt: 1 });
    await nextPool.release(next);
  }, 15_000);
  it("fences a delayed upload during orphan cleanup and re-sweeps late object tombstones", async () => {
    await store.createRun({ id: "r1", flow: "smoke", startedAt: 0 });
    let continueUpload!: () => void;
    const paused = new Promise<void>((resolve) => {
      continueUpload = resolve;
    });
    let uploaded!: () => void;
    const ready = new Promise<void>((resolve) => {
      uploaded = resolve;
    });
    objects.afterPut = async () => {
      uploaded();
      await paused;
    };
    const append = store.appendChunk("r1", "delayed", [event]).catch((error) => error as Error);
    await ready;
    await db!.pool.query(
      "UPDATE qa.event_chunks SET created_at=clock_timestamp()-interval '2 days' WHERE project_id=$1",
      [project]
    );
    await store.cleanOrphans(60_000);
    continueUpload();
    expect(String(await append)).toContain("abandoned");
    expect(await store.readEvents("r1")).toEqual([]);
    // A writer that completed PUT after the first DELETE still cannot commit.
    const { rows } = await db!.pool.query<{ object_key: string }>(
      "SELECT object_key FROM qa.event_chunks WHERE project_id=$1",
      [project]
    );
    objects.data.clear();
    objects.data.set(rows[0]!.object_key, new Uint8Array());
    await store.cleanOrphans(60_000);
    expect(objects.data.size).toBe(0);
  });
  it("rolls back an interrupted SQL transaction and leaves no partial resource claim", async () => {
    const client = await db!.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await client.query(
        "INSERT INTO qa.lease_resources(project_id,id,kind,canonical_id,secret_ref) VALUES($1,'uncommitted','account','uncommitted','fake-ref')",
        [project]
      );
      // Simulate a broken worker connection; PostgreSQL must release the entire transaction.
      client.on("error", () => {});
      await db!.pool.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
      await expect(client.query("COMMIT")).rejects.toThrow();
    } finally {
      client.release(true);
    }
    expect(await new PgQueries(db!, project).listResources()).toEqual([]);
  });
  it("projects step attempts/cost, filters queries and atomically rejects a finished run", async () => {
    await store.createRun({
      id: "r1",
      flow: "smoke",
      startedAt: 10,
      metadata: { publicLabel: "fixture" },
    });
    await store.createRun({ id: "r2", flow: "other", startedAt: 10 });
    await store.appendEvents("r1", [
      { seq: 1, t: 1, by: "system", kind: "step_started", actor: "alice", step: "login" },
      {
        seq: 2,
        t: 2,
        by: "system",
        kind: "step_finished",
        actor: "alice",
        step: "login",
        status: "passed",
      },
      { seq: 3, t: 3, by: "agent", kind: "usage", inputTokens: 1, outputTokens: 2, costUsd: 0.25 },
    ]);
    await store.finishRun("r1", { verdict: "passed", finishedAt: 20 });
    const queries = new PgQueries(db!, project);
    expect(await queries.listSteps("r1")).toEqual([
      { actor: "alice", step: "login", seq: 1, status: "passed", startedAt: 1, finishedAt: 2 },
    ]);
    expect(
      (await queries.listRuns({ flow: "smoke", verdict: "passed" })).map((r) => r.run.id)
    ).toEqual(["r1"]);
    expect(
      (await queries.listRuns({ before: { startedAt: 10, id: "r1" } })).map((r) => r.run.id)
    ).toEqual(["r2"]);
    const { rows } = await db!.pool.query(
      "SELECT cost_usd,heartbeat_at FROM qa.runs WHERE project_id=$1 AND id='r1'",
      [project]
    );
    expect(rows[0].cost_usd).toBe(0.25);
    expect(rows[0].heartbeat_at).toBeInstanceOf(Date);
    expect(
      (
        await db!.pool.query(
          "SELECT actor,status,finished_at FROM qa.lanes WHERE project_id=$1 AND run_id='r1'",
          [project]
        )
      ).rows
    ).toEqual([{ actor: "alice", status: "passed", finished_at: 10 }]);
    expect((await store.readEvents("r1", 1)).map((e) => e.seq)).toEqual([2, 3]);
    await expect(store.finishRun("r1", { verdict: "failed", finishedAt: 21 })).rejects.toThrow(
      "finished"
    );
    expect((await store.getRun("r1"))?.result?.verdict).toBe("passed");
  });
  it.each(["transaction", "migration"])(
    "keeps the child process alive when %s connection dies during non-SQL work",
    async (mode) => {
      const worker = fork(new URL("./testing/connection-worker.ts", import.meta.url), [mode], {
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        env: { PATH: process.env.PATH, QA_DATABASE_URL: fixture!.url },
      });
      let stderr = "";
      worker.stderr?.on("data", (data) => {
        stderr += data.toString();
      });
      const exited = once(worker, "exit");
      try {
        const message = once(worker, "message", { signal: AbortSignal.timeout(10_000) });
        const result = await Promise.race([
          message,
          exited.then(() => {
            throw new Error(`Connection worker crashed: ${stderr}`);
          }),
        ]);
        expect(result[0]).toEqual({ rejected: true, alive: true });
        expect(await exited).toEqual([0, null]);
      } finally {
        if (worker.exitCode === null && worker.signalCode === null) {
          worker.kill("SIGKILL");
          await exited;
        }
      }
    },
    15_000
  );
  it("repairs objects outside transactions, rejects a changed cursor, and reads each object once", async () => {
    await store.createRun({ id: "repair", flow: "smoke", startedAt: 0 });
    await store.appendChunk("repair", "one", [event]);
    const originalRead = objects.read.bind(objects);
    let reads = 0;
    objects.read = async (key) => {
      reads++;
      const { rows } = await db!.pool.query(
        "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction'"
      );
      expect(rows[0].count).toBe(0);
      return originalRead(key);
    };
    await store.repairEventIndex("repair");
    expect(reads).toBe(1);
    objects.read = async (key) => {
      await store.appendChunk("repair", "two", [{ ...event, seq: 2 }]);
      return originalRead(key);
    };
    await expect(store.repairEventIndex("repair")).rejects.toThrow("cursor changed");
    objects.read = originalRead;
    expect((await store.readEvents("repair")).map((e) => e.seq)).toEqual([1, 2]);
  });
  it("downloads only chunks after the requested cursor", async () => {
    await store.createRun({ id: "tail", flow: "smoke", startedAt: 0 });
    await store.appendChunk("tail", "one", [event]);
    await store.appendChunk("tail", "two", [
      { ...event, seq: 2 },
      { ...event, seq: 3 },
    ]);
    const originalRead = objects.read.bind(objects);
    const reads: string[] = [];
    objects.read = async (key) => {
      reads.push(key);
      if (key.includes("/one/")) throw new Error("Historical chunk must not be fetched");
      return originalRead(key);
    };
    expect((await store.readEvents("tail", 2)).map((e) => e.seq)).toEqual([3]);
    expect(reads).toHaveLength(1);
    expect(await store.readEvents("tail", 3)).toEqual([]);
    expect(reads).toHaveLength(1);
  });
  it("stops downloading at the page limit while retaining chunk integrity checks", async () => {
    await store.createRun({ id: "pages", flow: "smoke", startedAt: 0 });
    await store.appendChunk("pages", "one", [event, { ...event, seq: 2 }]);
    await store.appendChunk("pages", "two", [{ ...event, seq: 3 }]);
    await store.appendChunk("pages", "three", [{ ...event, seq: 4 }]);
    const originalRead = objects.read.bind(objects);
    const reads: string[] = [];
    objects.read = async (key) => {
      reads.push(key);
      return originalRead(key);
    };
    expect((await store.readEvents("pages", 0, 1)).map((e) => e.seq)).toEqual([1]);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toContain("/one/");
    reads.length = 0;
    expect((await store.readEvents("pages", 1, 2)).map((e) => e.seq)).toEqual([2, 3]);
    expect(reads).toHaveLength(2);
    expect(reads.some((key) => key.includes("/three/"))).toBe(false);
    const tail = [...objects.data.keys()].find((key) => key.includes("/three/"))!;
    objects.data.set(tail, Buffer.from("corrupt"));
    await expect(store.readEvents("pages", 3, 1)).rejects.toThrow("integrity");
    for (const limit of [0, -1, 1.5, Infinity])
      await expect(store.readEvents("pages", 0, limit)).rejects.toThrow("Invalid event limit");
  });
  it("bounds cleaned tombstone re-sweeps and reports only this sweep's work", async () => {
    await store.createRun({ id: "orphan", flow: "smoke", startedAt: 0 });
    objects.afterPut = async () => {
      throw new Error("upload interrupted");
    };
    await expect(store.appendChunk("orphan", "lost", [event])).rejects.toThrow();
    await db!.pool.query(
      "UPDATE qa.event_chunks SET created_at=clock_timestamp()-interval '2 days' WHERE project_id=$1",
      [project]
    );
    expect(await store.cleanOrphans(60_000)).toBe(1);
    expect(await store.cleanOrphans(60_000)).toBe(1);
    await db!.pool.query(
      "UPDATE qa.event_chunks SET cleaned_at=clock_timestamp()-interval '2 days' WHERE project_id=$1",
      [project]
    );
    let removes = 0;
    objects.remove = async () => {
      removes++;
    };
    expect(await store.cleanOrphans(60_000)).toBe(0);
    expect(removes).toBe(0);
  });
  it("rejects NUL before SQL or object writes and normalizes duplicate run errors", async () => {
    const invalidRuns: CreateRun[] = [
      { id: "bad", flow: "bad\0flow", startedAt: 0 },
      { id: "bad", flow: "smoke", startedAt: 0, metadata: { nested: ["bad\0value"] } },
      { id: "bad", flow: "smoke", startedAt: 0, metadata: { ["bad\0key"]: true } },
    ];
    for (const input of invalidRuns) await expect(store.createRun(input)).rejects.toThrow("NUL");
    expect(await store.listRuns()).toEqual([]);
    await store.createRun({ id: "good", flow: "smoke", startedAt: 0 });
    await expect(store.createRun({ id: "good", flow: "smoke", startedAt: 0 })).rejects.toThrow(
      "Run already exists"
    );
    await expect(
      store.appendEvents("good", [
        { seq: 1, t: 0, by: "system", kind: "step_started", actor: "a\0", step: "login" },
      ])
    ).rejects.toThrow("NUL");
    expect(objects.data.size).toBe(0);
    expect(
      (await db!.pool.query("SELECT * FROM qa.event_chunks WHERE project_id=$1", [project]))
        .rowCount
    ).toBe(0);
  });
  it("fails named allocation immediately by default and handles empty leases without DB access", async () => {
    await importResources(db!, project, [resource("a1")]);
    const owner = pool();
    const held = await owner.acquire({ ...spec, requests: [], resources: ["a1"] });
    const pending = pool().acquire(
      { runId: "r2", actor: "bob", resources: ["a1"] },
      AbortSignal.timeout(1000)
    );
    await expect(pending).rejects.toThrow("lease-timeout");
    await owner.release(held);
    const disconnected = new QaDatabase(fixture!.url);
    await disconnected.close();
    const emptyPool = new DbLeasePool(disconnected, project, "empty", async () => {
      throw new Error("No resolution expected");
    });
    const empty = await emptyPool.acquire({ runId: "r3", actor: "nobody", resources: [] });
    expect(empty.resources).toEqual({});
    expect(empty.allocations).toEqual([]);
    await emptyPool.release(empty);
    await emptyPool.release(empty);
  });
  it("runs with runtime DML grants while denying DDL and migration ledger access", async () => {
    const role = `qa_runtime_${randomUUID().replaceAll("-", "")}`;
    const password = randomUUID();
    const url = new URL(fixture!.url);
    url.username = role;
    url.password = password;
    const runtime = new QaDatabase(url.href, { max: 1 });
    await db!.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    try {
      await db!.pool.query(`GRANT USAGE ON SCHEMA qa TO ${role}`);
      await db!.pool.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA qa TO ${role}`
      );
      await db!.pool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA qa TO ${role}`);
      const restricted = new PgRunStore(runtime, project, objects);
      await restricted.createRun({ id: "runtime", flow: "smoke", startedAt: 0 });
      await restricted.appendEvents("runtime", [event]);
      expect(await restricted.readEvents("runtime")).toEqual([event]);
      await expect(runtime.pool.query("CREATE TABLE qa.forbidden(id text)")).rejects.toThrow(
        "permission denied"
      );
      await expect(
        runtime.pool.query("SELECT * FROM qa_migrations.__drizzle_migrations")
      ).rejects.toThrow("permission denied");
      await importResources(db!, project, [resource("runtime-account")]);
      const restrictedPool = new DbLeasePool(runtime, project, "runtime", async () => ({}));
      const lease = await restrictedPool.acquire({
        ...spec,
        resources: ["runtime-account"],
        requests: [],
      });
      await restrictedPool.release(lease);
    } finally {
      await runtime.close();
      await db!.pool.query(`DROP OWNED BY ${role}`);
      await db!.pool.query(`DROP ROLE ${role}`);
    }
  });
  it("allows migrations longer than the runtime statement timeout and restores it afterward", async () => {
    const database = `slow_${randomUUID().replaceAll("-", "")}`;
    await db!.pool.query(`CREATE DATABASE ${database}`);
    const url = new URL(fixture!.url);
    url.pathname = `/${database}`;
    const migrationDb = new QaDatabase(url.href, { max: 1 });
    const folder = await mkdtemp(join(tmpdir(), "qa-slow-migration-"));
    try {
      await mkdir(join(folder, "meta"));
      await writeFile(
        join(folder, "meta/_journal.json"),
        JSON.stringify({
          version: "7",
          dialect: "postgresql",
          entries: [{ idx: 0, version: "7", when: Date.now(), tag: "slow", breakpoints: true }],
        })
      );
      await writeFile(join(folder, "slow.sql"), "SELECT pg_sleep(10.2);");
      await migrateQa(migrationDb, folder);
      expect(
        (await migrationDb.pool.query("SHOW statement_timeout")).rows[0].statement_timeout
      ).toBe("10s");
      expect(
        (
          await migrationDb.pool.query(
            "SELECT count(*)::int AS count FROM qa_migrations.__drizzle_migrations"
          )
        ).rows[0].count
      ).toBe(1);
    } finally {
      await migrationDb.close();
      await rm(folder, { recursive: true, force: true });
      await db!.pool.query(`DROP DATABASE ${database} WITH (FORCE)`);
    }
  }, 20_000);
  it("upgrades main credential history, backfills submission timestamps and preserves older writers", async () => {
    const database = `submission_upgrade_${randomUUID().replaceAll("-", "")}`;
    await db!.pool.query(`CREATE DATABASE ${database}`);
    const url = new URL(fixture!.url);
    url.pathname = `/${database}`;
    const previous = new QaDatabase(url.toString());
    const folder = await mkdtemp(join(tmpdir(), "qa-submission-migration-"));
    try {
      await mkdir(join(folder, "meta"));
      const journal = JSON.parse(
        await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8")
      );
      const entries = journal.entries;
      journal.entries = entries.filter((entry: { idx: number }) => entry.idx <= 4);
      await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
      for (const entry of journal.entries)
        await copyFile(
          join(migrationsFolder, `${entry.tag}.sql`),
          join(folder, `${entry.tag}.sql`)
        );
      await migrateQa(previous, folder);
      const link = {
        userId: "alice",
        runtime: "claude-code" as const,
        secretRef: "projects/fake-cloud/secrets/qa-user-alice-claude-code/versions/latest",
        expiresAt: 2000,
      };
      const credentials = new PgCredentialStore(previous, "compat", "fake-cloud");
      await credentials.put(link);
      expect(
        (await previous.pool.query("SELECT to_regclass('qa.server_submissions') AS table_name"))
          .rows[0].table_name
      ).toBeNull();
      journal.entries = entries.filter((entry: { idx: number }) => entry.idx <= 5);
      const submission = journal.entries.at(-1);
      await copyFile(
        join(migrationsFolder, `${submission.tag}.sql`),
        join(folder, `${submission.tag}.sql`)
      );
      await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
      await migrateQa(previous, folder);
      const oldWrite = async (id: string, createdAt: string) => {
        await previous.pool.query(
          "INSERT INTO qa.batches(project_id,id,trigger) VALUES('compat',$1,'developer')",
          [id]
        );
        await previous.pool.query(
          "INSERT INTO qa.server_submissions(project_id,principal_id,idempotency_key,fingerprint,batch_id,response) VALUES('compat','owner',$1,'fingerprint',$1,$2)",
          [id, { createdAt }]
        );
      };
      const timestamp = "2026-01-01T00:00:00.000Z";
      await oldWrite("before", timestamp);
      await migrateQa(previous);
      await oldWrite("after", timestamp);
      const { rows } = await previous.pool.query(
        "SELECT batch_id,created_at FROM qa.server_submissions ORDER BY created_at DESC,batch_id"
      );
      expect(rows.map((row) => row.batch_id)).toEqual(["after", "before"]);
      expect(rows[1].created_at.toISOString()).toBe(timestamp);
      expect(rows[0].created_at.getTime()).toBeGreaterThan(new Date(timestamp).getTime());
      const index = await previous.pool.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname='qa' AND indexname='submission_created'"
      );
      expect(index.rows[0].indexdef).toContain(
        "(project_id, created_at DESC NULLS LAST, batch_id)"
      );
      expect(await credentials.get("alice", "claude-code")).toEqual(link);
      await migrateQa(previous);
      const ledger = await previous.pool.query(
        "SELECT created_at::double precision AS applied_at FROM qa_migrations.__drizzle_migrations ORDER BY created_at"
      );
      expect(ledger.rows.map((row) => row.applied_at)).toEqual(
        entries.map((entry: { when: number }) => entry.when)
      );
    } finally {
      await previous.close();
      await rm(folder, { recursive: true, force: true });
      await db!.pool.query(`DROP DATABASE ${database}`);
    }
  });
  it.each([0, 6, 13, 14, 15, 16, 17, 18, 19, 20])(
    "upgrades schema index %d additively and keeps its explicit-column writes working",
    async (lastMigration) => {
      const database = `upgrade_${randomUUID().replaceAll("-", "")}`;
      await db!.pool.query(`CREATE DATABASE ${database}`);
      const url = new URL(fixture!.url);
      url.pathname = `/${database}`;
      const previous = new QaDatabase(url.toString());
      const folder = await mkdtemp(join(tmpdir(), "qa-migration-"));
      try {
        await mkdir(join(folder, "meta"));
        const journal = JSON.parse(
          await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8")
        );
        const entries = journal.entries;
        expect(entries.at(-1)).toMatchObject({ idx: 21, tag: "0021_shared_finding_evidence" });
        expect(entries.at(-1).when).toBeGreaterThan(
          Math.max(...entries.slice(0, -1).map((entry: { when: number }) => entry.when))
        );
        journal.entries = entries.slice(0, lastMigration + 1);
        await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
        for (const entry of journal.entries)
          await copyFile(
            join(migrationsFolder, `${entry.tag}.sql`),
            join(folder, `${entry.tag}.sql`)
          );
        await migrateQa(previous, folder);
        const oldWrite = (id: string) =>
          previous.pool.query(
            "INSERT INTO qa.runs(project_id,id,flow,started_at) VALUES('compat',$1,'old-client',0)",
            [id]
          );
        await oldWrite("before");
        if (lastMigration === 19) {
          // Studio can be newer than the database: only the waits are missing then.
          const reader = new PgResourcesReader((text, values) => previous.pool.query(text, values));
          await expect(reader.waiting("compat", [])).rejects.toThrow("lease_wait");
          expect((await reader.inventory("compat")).resources).toEqual([]);
          expect((await reader.spend("compat", 0, [])).elsewhere.runs).toBe(1);
        }
        const oldRepeat = {
          startedAt: 1,
          finishedAt: 3,
          target: "staging",
          requested: 3,
          runs: [
            { runId: "before", verdict: "failed", category: "corvo-bug", extra: "preserve" },
            { runId: "passed", verdict: "passed", category: null },
            { runId: "flaky", verdict: "failed", category: "flaky" },
          ],
          unrelated: "preserve",
        };
        const otherRepeats = [
          null,
          {},
          { runs: [] },
          { runs: null },
          { runs: { malformed: true } },
        ];
        if (lastMigration === 15) {
          await previous.pool.query(
            "INSERT INTO qa.classification_labels(project_id,run_id,ordinal,category,reason,modified_by,modified_at) VALUES('compat','before',0,'corvo-bug','legacy','reviewer',0)"
          );
          const prediction = {
            category: "corvo-bug",
            reason: "legacy",
            confidence: 0.9,
            source: "model",
          };
          await previous.pool.query("UPDATE qa.classification_labels SET predicted=$1", [
            prediction,
          ]);
          await previous.pool.query(
            "UPDATE qa.runs SET classification='corvo-bug',metadata=$1 WHERE id='before'",
            [{ failureClassification: prediction, unrelated: "preserve" }]
          );
          for (const [index, repeat] of [oldRepeat, ...otherRepeats].entries())
            await previous.pool.query(
              "INSERT INTO qa.flow_statuses(project_id,flow,latest_repeat) VALUES('compat',$1,$2)",
              [`repeat-${index}`, repeat]
            );
          const next = entries[lastMigration + 1];
          journal.entries = entries.slice(0, lastMigration + 2);
          await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
          const sql = await readFile(join(migrationsFolder, `${next.tag}.sql`), "utf8");
          await writeFile(
            join(folder, `${next.tag}.sql`),
            sql + "\n--> statement-breakpoint\nSELECT missing_compatibility_function();"
          );
          await expect(migrateQa(previous, folder)).rejects.toThrow();
          await expect(
            previous.pool.query(
              "UPDATE qa.classification_labels SET category='product-bug' WHERE project_id='compat'"
            )
          ).rejects.toThrow();
          expect(
            (
              await previous.pool.query(
                "SELECT category FROM qa.classification_labels WHERE project_id='compat'"
              )
            ).rows[0].category
          ).toBe("corvo-bug");
          expect(
            (
              await previous.pool.query(
                "SELECT latest_repeat FROM qa.flow_statuses WHERE flow='repeat-0'"
              )
            ).rows[0].latest_repeat
          ).toEqual(oldRepeat);
        }
        if (lastMigration === 13)
          await previous.pool.query(
            "INSERT INTO qa.flow_statuses(project_id,flow,status,flaky_streak,generation) VALUES('compat','old-client','quarantined',3,1)"
          );
        if (lastMigration === 14)
          await previous.pool.query(
            "INSERT INTO qa.flow_statuses(project_id,flow) VALUES('compat','recorded-before-lifecycle')"
          );
        let legacyRows;
        if (lastMigration === 17) {
          const prediction = {
            category: "product-bug",
            reason: "before 0018",
            source: "model",
            confidence: 0.9,
          };
          await previous.pool.query(
            "UPDATE qa.runs SET classification='product-bug',metadata=$1 WHERE id='before'",
            [{ failureClassification: prediction, extra: "keep" }]
          );
          await previous.pool.query(
            `INSERT INTO qa.classification_labels(project_id,run_id,ordinal,category,reason,modified_by,modified_at,predicted)
             VALUES('compat','before',0,'test-case','legacy label','reviewer',0,$1)`,
            [prediction]
          );
          legacyRows = (
            await previous.pool.query(
              `SELECT r.classification,r.metadata,l.category,l.predicted FROM qa.runs r
             JOIN qa.classification_labels l ON (l.project_id,l.run_id)=(r.project_id,r.id)`
            )
          ).rows;
          const next = entries[lastMigration + 1];
          journal.entries = entries.slice(0, lastMigration + 2);
          await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
          const sql = await readFile(join(migrationsFolder, `${next.tag}.sql`), "utf8");
          await writeFile(
            join(folder, `${next.tag}.sql`),
            sql + "\n--> statement-breakpoint\nSELECT missing_taxonomy_function();"
          );
          await expect(migrateQa(previous, folder)).rejects.toThrow();
          await expect(
            previous.pool.query("SELECT details FROM qa.classification_labels")
          ).rejects.toMatchObject({ code: "42703" });
          await expect(
            previous.pool.query("UPDATE qa.runs SET classification='custom-bug'")
          ).rejects.toMatchObject({ code: "23514" });
        }
        if (lastMigration === 18)
          await previous.pool.query(
            `INSERT INTO qa.flow_statuses(project_id,flow,status,generation,latest_repeat)
             VALUES('compat','old-client','quarantined',2,$1)`,
            [oldRepeat]
          );
        if (lastMigration === 15) {
          journal.entries = entries.slice(0, 18);
          await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
          for (const entry of entries.slice(16, 18))
            await copyFile(
              join(migrationsFolder, `${entry.tag}.sql`),
              join(folder, `${entry.tag}.sql`)
            );
          await migrateQa(previous, folder);
        } else {
          await Promise.all([migrateQa(previous), migrateQa(previous)]);
        }
        await oldWrite("after");
        if (lastMigration === 15) {
          await previous.pool.query(
            "INSERT INTO qa.classification_labels(project_id,run_id,ordinal,category,reason,modified_by,modified_at) VALUES('compat','after',0,'product-bug','new','reviewer',0)"
          );
          expect(
            (
              await previous.pool.query(
                "SELECT category FROM qa.classification_labels ORDER BY run_id"
              )
            ).rows.map((row) => row.category)
          ).toEqual(["product-bug", "product-bug"]);
          expect(
            (
              await previous.pool.query(
                "SELECT predicted FROM qa.classification_labels WHERE run_id='before'"
              )
            ).rows[0].predicted
          ).toEqual({
            category: "product-bug",
            reason: "legacy",
            confidence: 0.9,
            source: "model",
          });
          expect(
            (
              await previous.pool.query(
                "SELECT classification,metadata FROM qa.runs WHERE id='before'"
              )
            ).rows[0]
          ).toEqual({
            classification: "product-bug",
            metadata: {
              failureClassification: {
                category: "product-bug",
                reason: "legacy",
                confidence: 0.9,
                source: "model",
              },
              unrelated: "preserve",
            },
          });
          expect(
            (
              await previous.pool.query("SELECT latest_repeat FROM qa.flow_statuses ORDER BY flow")
            ).rows.map((row) => row.latest_repeat)
          ).toEqual([
            {
              ...oldRepeat,
              runs: oldRepeat.runs.map((run, index) =>
                index === 0 ? { ...run, category: "product-bug" } : run
              ),
            },
            ...otherRepeats,
          ]);
          const tables = await previous.pool.query<{ tablename: string }>(
            "SELECT tablename FROM pg_tables WHERE schemaname='qa' ORDER BY tablename"
          );
          expect(tables.rows.length).toBeGreaterThan(0);
          for (const { tablename } of tables.rows) {
            const quoted = `"${tablename.replaceAll('"', '""')}"`;
            const remaining = await previous.pool.query(
              `SELECT count(*)::int AS count FROM qa.${quoted} t WHERE to_jsonb(t)::text LIKE $1`,
              ["%corvo-bug%"]
            );
            expect(remaining.rows[0].count, `Legacy category remains in ${tablename}`).toBe(0);
          }
          for (const query of [
            "UPDATE qa.classification_labels SET category='corvo-bug'",
            `UPDATE qa.classification_labels SET predicted='{"category":"corvo-bug"}'`,
            "UPDATE qa.runs SET classification='corvo-bug'",
            `UPDATE qa.runs SET metadata='{"failureClassification":{"category":"corvo-bug"}}'`,
          ])
            await expect(previous.pool.query(query)).rejects.toThrow();
          await expect(
            previous.pool.query("UPDATE qa.classification_labels SET category='unknown'")
          ).rejects.toThrow();
          await migrateQa(previous);
        }
        if (lastMigration === 17) {
          const preserved = await previous.pool.query(
            `SELECT r.classification,r.metadata,l.category,l.predicted FROM qa.runs r
             JOIN qa.classification_labels l ON (l.project_id,l.run_id)=(r.project_id,r.id)`
          );
          expect(preserved.rows).toEqual(legacyRows);
          const details = { taxonomy: { project: "compat", version: "test-v1" } };
          const prediction = { category: "custom-bug", ...details };
          await previous.pool.query(
            "UPDATE qa.runs SET classification='custom-bug',metadata=$1 WHERE id='after'",
            [{ failureClassification: prediction }]
          );
          await previous.pool.query(
            `INSERT INTO qa.classification_labels(project_id,run_id,ordinal,category,reason,modified_by,modified_at,predicted,details)
             VALUES('compat','after',0,'custom-bug','custom label','reviewer',0,$1,$2)`,
            [prediction, details]
          );
          const inconsistent = [
            ["UPDATE qa.runs SET classification='' WHERE id='after'", []],
            ["UPDATE qa.runs SET classification='other' WHERE id='after'", []],
            [
              "UPDATE qa.runs SET metadata=$1 WHERE id='after'",
              [
                {
                  failureClassification: {
                    ...prediction,
                    taxonomy: { ...details.taxonomy, project: "other" },
                  },
                },
              ],
            ],
            [
              "UPDATE qa.runs SET metadata=$1 WHERE id='after'",
              [{ failureClassification: { ...prediction, taxonomy: { project: "compat" } } }],
            ],
            [
              "UPDATE qa.runs SET metadata=$1 WHERE id='after'",
              [{ failureClassification: { category: false, ...details } }],
            ],
            [
              "UPDATE qa.classification_labels SET predicted=$1 WHERE run_id='after'",
              [JSON.stringify(1)],
            ],
            [
              "UPDATE qa.classification_labels SET details=$1 WHERE run_id='after'",
              [JSON.stringify([])],
            ],
          ] as const;
          for (const [sql, values] of inconsistent)
            await expect(previous.pool.query(sql, [...values])).rejects.toMatchObject({
              code: "23514",
            });
          await previous.pool.query(
            "UPDATE qa.runs SET classification=NULL,metadata=$1 WHERE id='after'",
            [{ failureClassification: { category: null, ...details } }]
          );
          await migrateQa(previous);
        }
        await previous.pool.query(
          "UPDATE qa.runs SET usage=$1,error_reason='budget' WHERE id='after'",
          [{ inputTokens: 1, outputTokens: 2, costUsd: 0.3, actions: 1, minutes: 1, e2bMinutes: 0 }]
        );
        expect(
          (await previous.pool.query("SELECT usage,error_reason FROM qa.runs WHERE id='after'"))
            .rows[0]
        ).toMatchObject({ usage: { costUsd: 0.3 }, error_reason: "budget" });
        if (lastMigration === 13)
          expect(
            (
              await previous.pool.query(
                "SELECT status,flaky_streak,generation FROM qa.flow_statuses WHERE project_id='compat' AND flow='old-client'"
              )
            ).rows[0]
          ).toEqual({ status: "quarantined", flaky_streak: 3, generation: 1 });
        if (lastMigration === 14)
          expect(
            (
              await previous.pool.query(
                "SELECT status,first_run_id,accepted_at,retired_at FROM qa.flow_statuses WHERE project_id='compat' AND flow='recorded-before-lifecycle'"
              )
            ).rows[0]
          ).toEqual({ status: "active", first_run_id: null, accepted_at: null, retired_at: null });
        if (lastMigration === 18) {
          expect(
            (
              await previous.pool.query(
                "SELECT status,generation,latest_repeat FROM qa.flow_statuses WHERE project_id='compat' AND flow='old-client'"
              )
            ).rows[0]
          ).toEqual({ status: "quarantined", generation: 2, latest_repeat: oldRepeat });
          expect(
            (await previous.pool.query("SELECT count(*)::int AS count FROM qa.trial_groups"))
              .rows[0].count
          ).toBe(0);
        }
        expect(
          (
            await previous.pool.query(
              "SELECT created_at::double precision AS applied_at FROM qa_migrations.__drizzle_migrations ORDER BY created_at"
            )
          ).rows.map((row) => row.applied_at)
        ).toEqual(entries.map((entry: { when: number }) => entry.when));
        const { rows } = await previous.pool.query(
          "SELECT id,cost_usd,heartbeat_at FROM qa.runs ORDER BY id"
        );
        expect(rows.map((r) => [r.id, r.cost_usd, r.heartbeat_at])).toEqual([
          ["after", 0, null],
          ["before", 0, null],
        ]);
        expect(
          (await previous.pool.query("SELECT count(*)::int AS count FROM qa.findings")).rows[0]
            .count
        ).toBe(0);
      } finally {
        await previous.close();
        await rm(folder, { recursive: true, force: true });
        await db!.pool.query(`DROP DATABASE ${database}`);
      }
    }
  );
});
