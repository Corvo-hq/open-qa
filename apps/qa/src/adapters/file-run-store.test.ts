import { mkdir, mkdtemp, readFile, appendFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runStoreContract } from "@corvo/qa-engine/testing";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { FileRunStore } from "./file-run-store.ts";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-runs-"));
  roots.push(root);
  return { root, store: new FileRunStore(root) };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const event: RunEvent = { seq: 1, t: 0, by: "system", kind: "run_phase", phase: "queued" };

it("passes the shared RunStore contract on disk", async () => {
  const { store } = await fixture();
  await runStoreContract(store, (id) => store.readEvents(id));
});

it("reopens runs, resumes by sequence and lists the most recent first", async () => {
  const { root, store } = await fixture();
  await store.createRun({ id: "old", flow: "smoke", startedAt: 1 });
  await store.createRun({ id: "new", flow: "smoke", startedAt: 2 });
  await store.appendEvents("new", [event, { ...event, seq: 4, t: 2 }]);
  await store.finishRun("new", { verdict: "passed", finishedAt: 3 });
  const reopened = new FileRunStore(root);
  expect((await reopened.getRun("new"))?.result).toEqual({ verdict: "passed", finishedAt: 3 });
  expect(await reopened.getRun("missing")).toBeUndefined();
  expect(await reopened.readEvents("new", 1)).toEqual([{ ...event, seq: 4, t: 2 }]);
  expect((await reopened.listRuns(1)).map((item) => item.run.id)).toEqual(["new"]);
  const index = JSON.parse(await readFile(join(root, "runs/new/run.json"), "utf8"));
  expect(index.eventIndex).toMatchObject({ count: 2, lastSeq: 4, lastT: 2 });
});

it("serializes concurrent writers from independent instances", async () => {
  const { root, store } = await fixture();
  const other = new FileRunStore(root);
  const created = await Promise.allSettled([
    store.createRun({ id: "r1", flow: "x", startedAt: 0 }),
    other.createRun({ id: "r1", flow: "x", startedAt: 0 }),
  ]);
  expect(created.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  const writes = await Promise.allSettled([
    store.appendEvents("r1", [event]),
    other.appendEvents("r1", [event]),
  ]);
  expect(writes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  expect(await store.readEvents("r1")).toEqual([event]);
  await store.finishRun("r1", { verdict: "passed", finishedAt: 1 });
  await expect(other.finishRun("r1", { verdict: "failed", finishedAt: 2 })).rejects.toThrow(
    "finished"
  );
});

it("ignores and repairs an uncommitted log tail after an interrupted append", async () => {
  const { root, store } = await fixture();
  await store.createRun({ id: "r1", flow: "x", startedAt: 0 });
  await store.appendEvents("r1", [event]);
  await appendFile(join(root, "runs/r1/events.ndjson"), '{"broken":');
  expect(await store.readEvents("r1")).toEqual([event]);
  await store.appendEvents("r1", [{ ...event, seq: 2 }]);
  expect((await store.readEvents("r1")).map((item) => item.seq)).toEqual([1, 2]);
  expect(
    (await readFile(join(root, "runs/r1/events.ndjson"), "utf8")).split("\n").filter(Boolean)
  ).toHaveLength(2);
});

it("rejects unknown runs and unsafe run IDs without writing outside the root", async () => {
  const { store } = await fixture();
  await expect(store.finishRun("missing", { verdict: "error", finishedAt: 0 })).rejects.toThrow(
    "Unknown run"
  );
  await expect(store.createRun({ id: "../escape", flow: "x", startedAt: 0 })).rejects.toThrow(
    "run ID"
  );
});

it("lists healthy runs while skipping malformed metadata and unrelated directories", async () => {
  const { root, store } = await fixture();
  await store.createRun({ id: "healthy", flow: "x", startedAt: 0 });
  await mkdir(join(root, "runs/old.backup"));
  await mkdir(join(root, "runs/broken"));
  await writeFile(join(root, "runs/broken/run.json"), "{");
  await mkdir(join(root, "runs/invalid"));
  await writeFile(join(root, "runs/invalid/run.json"), "{}");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect((await store.listRuns()).map((item) => item.run.id)).toEqual(["healthy"]);
    expect(stderr.mock.calls).toEqual([
      [
        "Skipped 2 unreadable run record(s). Convert legacy metadata or repair invalid records before listing runs.\n",
      ],
    ]);
    await rm(join(root, "runs/broken"), { recursive: true });
    await rm(join(root, "runs/invalid"), { recursive: true });
    stderr.mockClear();
    expect((await store.listRuns()).map((item) => item.run.id)).toEqual(["healthy"]);
    expect(stderr).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
  }
});

it("rejects unsafe new snapshots with a fixed diagnostic", async () => {
  const { store } = await fixture();
  await expect(
    store.createRun({
      id: "unsafe",
      flow: "test",
      startedAt: 0,
      metadata: { executionSnapshot: { schemaVersion: 1, token: "secret-sentinel" } },
    })
  ).rejects.toThrow(/^Invalid execution snapshot$/);
  expect(await store.getRun("unsafe")).toBeUndefined();
});

it("rejects classifications supplied as new run metadata", async () => {
  const { store } = await fixture();
  await expect(
    store.createRun({
      id: "invalid-classification",
      flow: "test",
      startedAt: 0,
      metadata: { failureClassification: { category: "product-bug" } },
    })
  ).rejects.toThrow("Set failure classification through the classification store");
  expect(await store.getRun("invalid-classification")).toBeUndefined();
});

it("atomically retains findings with outcomes and reads older files without findings", async () => {
  const { root, store } = await fixture();
  await store.createRun({ id: "review", flow: "fake", startedAt: 0 });
  const path = join(root, "runs/review/run.json");
  const legacy = JSON.parse(await readFile(path, "utf8"));
  delete legacy.findings;
  await writeFile(path, JSON.stringify(legacy));
  expect((await store.getRun("review"))?.findings).toEqual([]);
  const finding = {
    actor: "visitor",
    step: "load",
    category: "other" as const,
    severity: "medium" as const,
    description: "No loading feedback",
    eventSeqs: [2],
    shots: ["shots/load.png"],
  };
  await store.finishRun("review", { verdict: "passed", finishedAt: 10, findings: [finding] });
  const reopened = await new FileRunStore(root).getRun("review");
  expect(reopened?.result?.verdict).toBe("passed");
  expect(reopened?.findings).toEqual([finding]);
});

it("retains findings from multiple review batches without the per-call limit", async () => {
  const { store } = await fixture();
  await store.createRun({ id: "batched", flow: "review", startedAt: 0 });
  const findings = Array.from({ length: 33 }, (_, index) => ({
    actor: "visitor",
    step: `step${index}`,
    category: "other" as const,
    severity: "low" as const,
    description: "Unclear loading feedback",
    eventSeqs: [1],
    shots: [],
  }));
  await store.finishRun("batched", { verdict: "passed", finishedAt: 10, findings });
  expect((await store.getRun("batched"))?.findings).toEqual(findings);
});

it("excludes budget-truncated attempts before selecting five estimation samples", async () => {
  const { store } = await fixture();
  for (let index = 0; index < 8; index++) {
    const id = `sample-${index}`;
    await store.createRun({ id, flow: "sample", startedAt: index });
    await store.finishRun(id, {
      verdict: "error",
      finishedAt: index + 1,
      ...(index >= 5 && { errorReason: "budget" as const }),
      usage: { inputTokens: index, outputTokens: 0, actions: index, minutes: 1, e2bMinutes: 0 },
    });
  }
  expect((await store.recentUsage("sample")).map((s) => s.actions)).toEqual([4, 3, 2, 1, 0]);
});

it("persists a classifier budget denial after a failed attempt has finished", async () => {
  const { root, store } = await fixture();
  await store.createRun({ id: "r1", flow: "fixture", startedAt: 0 });
  await store.finishRun("r1", { verdict: "failed", finishedAt: 1 });
  await store.recordBudget("r1", {
    limitUsd: 1,
    spentUsd: 0.99,
    reservedUsd: 0,
    blockedRequests: 1,
  });
  expect((await new FileRunStore(root).getRun("r1"))?.result).toMatchObject({
    verdict: "failed",
    errorReason: "budget",
  });
});
