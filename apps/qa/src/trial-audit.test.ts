import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FileTrialAudit } from "./adapters/file-trial-audit";
import { buildResultTrace, resultCaseId } from "./result-trace";
import { summarizeTrial, type TrialGroup, type TrialReceipt } from "./trial-audit";

function plan(batchId: string): TrialGroup {
  const caseId = resultCaseId("project", "checkout");
  return {
    schemaVersion: 1,
    groupId: `trial:${batchId}:${caseId}`,
    projectId: "project",
    batchId,
    caseId,
    flow: "checkout",
    caseRevision: "a".repeat(64),
    target: "local",
    targetRevision: "b".repeat(40),
    generation: null,
    planned: 5,
    startedAt: 10,
    environment: {},
  };
}

function start(
  group: TrialGroup,
  index: number,
  attemptId: string,
  retryOf?: string
): TrialReceipt {
  return {
    kind: "attempt-started",
    trace: buildResultTrace({
      projectId: group.projectId,
      flow: group.flow,
      attemptId,
      retryOf,
      batchId: group.batchId,
      caseRevision: group.caseRevision,
      target: group.target,
      targetRevision: group.targetRevision,
      parameters: {},
      trial: { groupId: group.groupId, count: group.planned, index },
    }),
  };
}

it.each([
  { verdict: "failed", lower: 0, upper: 0.7934507 },
  { verdict: "passed", lower: 0.2065493, upper: 1 },
] as const)("reports the 95% Wilson interval for one $verdict trial", ({ verdict, lower, upper }) => {
  const group = { ...plan("one-trial"), planned: 1 };
  const attemptId = "only-attempt";
  const summary = summarizeTrial({
    group,
    receipts: [
      start(group, 1, attemptId),
      { kind: "attempt-finished", attemptId, at: 12, verdict },
      { kind: "trial-finished", index: 1, attemptId, quarantined: false },
    ],
  });
  expect(summary.first).toEqual(summary.final);
  expect(summary.final.n).toBe(1);
  expect(summary.final.interval?.lower).toBeCloseTo(lower, 6);
  expect(summary.final.interval?.upper).toBeCloseTo(upper, 6);
});

it("keeps immutable groups and separates retries, cancellation and an unstarted trial after restarting", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-trial-audit-"));
  try {
    const first = plan("batch-one");
    const second = { ...plan("batch-two"), startedAt: 40 };
    const store = new FileTrialAudit(root, "project");
    await Promise.all([store.create(first), store.create(first)]);
    await expect(store.create({ ...first, planned: 4 })).rejects.toThrow("Conflicting immutable");
    await expect(store.append(first.groupId, start(second, 1, "wrong-group"))).rejects.toThrow(
      "identity mismatch"
    );
    const attempts = [
      { index: 1, id: "one", verdict: "passed" },
      { index: 2, id: "two", verdict: "failed" },
      { index: 2, id: "two-retry", retryOf: "two", verdict: "passed" },
      { index: 3, id: "three", verdict: "error", outcome: "blocked" },
      { index: 4, id: "four", verdict: "canceled" },
    ] as const;
    for (const attempt of attempts) {
      const { id, index, verdict } = attempt;
      await store.append(
        first.groupId,
        start(first, index, id, "retryOf" in attempt ? attempt.retryOf : undefined)
      );
      const finish = {
        kind: "attempt-finished" as const,
        attemptId: id,
        at: 12,
        verdict,
        observation: { browser: "baseline" },
        ...("outcome" in attempt && { outcome: attempt.outcome }),
      };
      await store.append(first.groupId, finish);
      if (id !== "two")
        await store.append(first.groupId, {
          kind: "trial-finished",
          index,
          attemptId: id,
          quarantined: false,
        });
    }
    await expect(
      store.append(first.groupId, {
        kind: "attempt-finished",
        attemptId: "one",
        at: 13,
        verdict: "failed",
      })
    ).rejects.toThrow("Conflicting immutable");
    await store.create(second);
    await store.append(second.groupId, start(second, 1, "running"));
    const reopened = new FileTrialAudit(root, "project");
    expect(await reopened.list("checkout")).toEqual([second, first]);
    expect(await new FileTrialAudit(root, "other").get(first.groupId)).toBeUndefined();
    const history = (await reopened.get(first.groupId))!;
    const summary = summarizeTrial(history);
    expect(summary).toMatchObject({
      finishedAt: null,
      completed: 4,
      counts: { passed: 2, blocked: 1, canceled: 1, pending: 0, notRun: 1 },
      first: { passed: 1, n: 3, fraction: 1 / 3 },
      final: { passed: 2, n: 3, fraction: 2 / 3 },
    });
    expect(summary.final.interval?.lower).toBeCloseTo(0.20766, 4);
    expect(summary.trials[1]).toMatchObject({
      executionId: "execution:two",
      outcome: "passed",
      firstOutcome: "failed",
    });
    expect(summary.trials[1]?.attempts).toHaveLength(2);
    expect(summarizeTrial((await reopened.get(second.groupId))!)).toMatchObject({
      counts: { pending: 1, notRun: 4 },
      first: { n: 0, interval: null },
      final: { n: 0, interval: null },
    });
    expect(summarizeTrial({ ...history, group: { ...first, independent: false } })).toMatchObject({
      confidence: { comparable: false, mixed: false },
      final: { n: 3, interval: null },
    });
    const mixed = summarizeTrial({
      ...history,
      receipts: history.receipts.map((receipt) =>
        receipt.kind === "attempt-finished" && receipt.attemptId === "three"
          ? { ...receipt, observation: { browser: "different" } }
          : receipt
      ),
    });
    expect(mixed).toMatchObject({ confidence: { mixed: true }, first: { n: 3, interval: null } });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
