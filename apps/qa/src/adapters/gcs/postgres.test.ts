import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { QaDatabase, migrateQa } from "../../db/database";
import { postgresFixture } from "../../db/testing/postgres";
import { PgRunStore } from "../pg-run-store";
import { GcsEventObjects } from "./client";
import { FakeGcs } from "./testing/fake-client";
import { GcsArtifactStore, recordingFreeReport } from "./artifact-store";
import { PgArtifactCatalog } from "./pg-catalog";
import { sha256 } from "../../db/event-chunks";

const fixture = await postgresFixture();
const db = fixture ? new QaDatabase(fixture.url) : undefined;
afterAll(async () => {
  await db?.close();
  await fixture?.cleanup();
});
const event: RunEvent = { seq: 1, t: 1, by: "system", kind: "run_phase", phase: "queued" };
describe.skipIf(!fixture)("fake GCS + local PostgreSQL durability", () => {
  let project: string, client: FakeGcs, runs: PgRunStore;
  beforeEach(async () => {
    await migrateQa(db!);
    project = randomUUID();
    client = new FakeGcs();
    runs = new PgRunStore(db!, project, new GcsEventObjects(client, project));
    await runs.createRun({ id: "r1", flow: "fake", startedAt: Date.now() });
  });
  it("hides an uploaded chunk across a crash and commits a retried batch exactly once", async () => {
    client.afterWrite = async () => {
      throw new Error("crash after upload");
    };
    await expect(runs.appendChunk("r1", "batch1", [event])).rejects.toThrow("upload failed");
    expect(client.data.size).toBe(1);
    expect(await runs.readEvents("r1")).toEqual([]);
    const cursor = await db!.pool.query("SELECT last_seq FROM qa.runs WHERE project_id=$1", [
      project,
    ]);
    expect(Number(cursor.rows[0].last_seq)).toBe(0);
    client.afterWrite = undefined;
    await runs.appendChunk("r1", "batch1", [event]);
    await runs.appendChunk("r1", "batch1", [event]);
    expect(await runs.readEvents("r1")).toEqual([event]);
    expect(client.data.size).toBe(1);
  });
  it("cleans orphan chunks without deleting committed events, including a late object", async () => {
    await runs.appendChunk("r1", "committed", [event]);
    client.afterWrite = async () => {
      throw new Error("crash");
    };
    await expect(runs.appendChunk("r1", "orphan", [{ ...event, seq: 2, t: 2 }])).rejects.toThrow();
    client.afterWrite = undefined;
    const { rows } = await db!.pool.query<{ object_key: string }>(
      "UPDATE qa.event_chunks SET created_at=clock_timestamp()-interval '2 days' WHERE project_id=$1 AND id='orphan' RETURNING object_key",
      [project]
    );
    await runs.cleanOrphans(60000);
    expect(client.data.size).toBe(1);
    await client.write(`open-qa-runs/${rows[0]!.object_key}`, Buffer.from("late"));
    await runs.cleanOrphans(60000);
    expect(client.data.size).toBe(1);
    expect(await runs.readEvents("r1")).toEqual([event]);
    await expect(runs.appendChunk("r1", "orphan", [{ ...event, seq: 2, t: 2 }])).rejects.toThrow(
      "abandoned"
    );
  });
  it("commits artifact indexes after upload, isolates projects and rechecks scan policy under SQL lock", async () => {
    const data = Buffer.from("offline report");
    await db!.pool.query(
      "INSERT INTO qa.batches(project_id,id,trigger) VALUES($1,'batch1','fake')",
      [project]
    );
    await db!.pool.query("UPDATE qa.runs SET batch_id='batch1',metadata=$2 WHERE project_id=$1", [
      project,
      {
        recordKeep: "all",
        artifactScan: { status: "passed", files: { "report.html": sha256(data) }, findings: [] },
      },
    ]);
    const catalog = new PgArtifactCatalog(db!, project),
      store = new GcsArtifactStore(client, project, catalog);
    vi.spyOn(catalog, "commit").mockRejectedValueOnce(new Error("SQL crash"));
    const artifact = { path: "report.html", bytes: data.length, contentType: "text/html" };
    await expect(store.put("r1", artifact, data)).rejects.toThrow("SQL crash");
    expect(await catalog.artifact("r1", "report.html")).toBeUndefined();
    await store.put("r1", artifact, data);
    await store.reportUrl("r1");
    expect(await new PgArtifactCatalog(db!, "other").run("r1")).toBeUndefined();
    await expect(
      new GcsArtifactStore(client, "other", new PgArtifactCatalog(db!, "other")).reportUrl("r1")
    ).rejects.toThrow("scope");
    await db!.pool.query(
      "UPDATE qa.runs SET verdict='passed',metadata=jsonb_set(metadata,'{recordKeep}','\"failed\"') WHERE project_id=$1",
      [project]
    );
    await expect(store.reportUrl("r1")).rejects.toThrow("exclude");
    await store.pruneRecordings("r1");
    expect(await catalog.artifact("r1", "report.html")).toBeUndefined();
    const safe = recordingFreeReport("r1");
    await db!.pool.query(
      "UPDATE qa.runs SET metadata=jsonb_set(metadata,'{artifactScan}',$2::jsonb) WHERE project_id=$1",
      [
        project,
        JSON.stringify({ status: "passed", files: { "report.html": sha256(safe) }, findings: [] }),
      ]
    );
    await catalog.recordScan("r1", {
      status: "passed",
      files: { "report.html": sha256(safe) },
      findings: [],
    });
    await store.put("r1", { ...artifact, bytes: safe.length }, safe);
    await store.pruneRecordings("r1");
    await store.reportUrl("r1");
    const saved = await catalog.artifact("r1", "report.html");
    await db!.pool.query(
      "UPDATE qa.runs SET metadata=jsonb_set(metadata,'{artifactScanPending,files}','{}') WHERE project_id=$1",
      [project]
    );
    await expect(catalog.commit("r1", [saved!])).rejects.toThrow("policy changed");
  });
  it("keeps published A readable after scanning B and a rolled-back B publication", async () => {
    await db!.pool.query(
      "INSERT INTO qa.batches(project_id,id,trigger) VALUES($1,'batch1','fake')",
      [project]
    );
    await db!.pool.query("UPDATE qa.runs SET batch_id='batch1',metadata=$2 WHERE project_id=$1", [
      project,
      { recordKeep: "all" },
    ]);
    const catalog = new PgArtifactCatalog(db!, project);
    const store = new GcsArtifactStore(client, project, catalog);
    const path = "report.html";
    const a = Buffer.from("published report A"),
      b = Buffer.from("pending report B");
    const artifactA = { path, bytes: a.length, contentType: "text/html" };
    const artifactB = { ...artifactA, bytes: b.length };
    await catalog.recordScan("r1", {
      status: "passed",
      files: { [path]: sha256(a) },
      findings: [],
    });
    await store.put("r1", artifactA, a);
    const published = await catalog.artifact("r1", path);
    await store.reportUrl("r1");
    await catalog.recordScan("r1", {
      status: "passed",
      files: { [path]: sha256(b) },
      findings: [],
    });
    expect(await catalog.artifact("r1", path)).toEqual(published);
    await expect(store.reportUrl("r1")).resolves.toContain(published!.objectKey);
    // An invalid second artifact fails after B's row write, forcing a real rollback.
    await expect(
      catalog.commit("r1", [
        {
          ...artifactB,
          objectKey: `open-qa-runs/${project}/batch1/r1/b/${path}`,
          sha256: sha256(b),
        },
        { ...artifactB, path: "invalid.html", objectKey: "invalid", sha256: "invalid" },
      ])
    ).rejects.toThrow();
    expect(await catalog.artifact("r1", path)).toEqual(published);
    await expect(store.reportUrl("r1")).resolves.toContain(published!.objectKey);
    await store.put("r1", artifactB, b);
    await expect(store.reportUrl("r1")).resolves.not.toContain(published!.objectKey);
  });
});
