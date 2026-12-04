import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEventSchema, type Usage } from "@corvo/qa-engine/protocol";
import { expect, it } from "vitest";
import { FileRunStore } from "./adapters/file-run-store";
import { AttemptAuditCapture, projectAttemptAudit } from "./attempt-audit";
import { readJudgeReviews, recordJudgeReview } from "./judge-review-store";

it("preserves objective outcomes and the model's original judgment when a human corrects it", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-judge-review-"));
  try {
    const audit = new AttemptAuditCapture();
    audit.record([
      runEventSchema.parse({
        kind: "expect_result",
        by: "conductor",
        seq: 1,
        t: 1,
        actor: "visitor",
        step: "verify",
        condition: { type: "http.status", with: {} },
        result: { passed: true, evidence: {} },
      }),
      runEventSchema.parse({
        kind: "judge_result",
        seq: 2,
        t: 2,
        by: "conductor",
        actor: "visitor",
        step: "verify",
        condition: "Verify checkout",
        result: {
          verdict: "failed",
          confidence: 0.9,
          reason: "Fixture falsely reported a failure",
          evidence: { rubricVersion: "v1", rubricHash: "hash" },
        },
      }),
    ]);
    const metadata = { attemptAudit: audit.document() };
    expect(projectAttemptAudit(metadata)?.judges[0]).toMatchObject({
      eventSeq: 2,
      reviewStatus: "pending",
      rubricVersion: "v1",
      outcome: [{ eventSeq: 1, type: "http.status", passed: true }],
    });
    await recordJudgeReview(root, undefined, "project", "run", {
      schemaVersion: 1,
      eventSeq: 2,
      actor: "operator",
      at: 3,
      verdict: "passed",
      reason: "HTTP outcome verified",
    });
    await recordJudgeReview(root, undefined, "project", "run", {
      schemaVersion: 1,
      eventSeq: 2,
      actor: "maintainer",
      at: 4,
      verdict: "passed",
      reason: "Replay verified",
    });
    const decisions = await readJudgeReviews(root, undefined, "project", "run");
    expect(decisions).toHaveLength(2);
    expect(projectAttemptAudit(metadata, undefined, decisions)?.judges[0]).toMatchObject({
      verdict: "failed",
      effectiveVerdict: "passed",
      reviewStatus: "reviewed",
      reviews: [
        expect.objectContaining({ actor: "operator", at: 3 }),
        expect.objectContaining({ actor: "maintainer", at: 4 }),
      ],
    });
    expect(await readJudgeReviews(root, undefined, "other", "run")).toEqual([]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it("bills late classifier use to its attempt once and retains the known subtotal and unknown costs", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-attempt-usage-"));
  try {
    const store = new FileRunStore(root);
    await store.createRun({ id: "run", flow: "checkout", startedAt: 1 });
    await store.finishRun("run", {
      verdict: "failed",
      finishedAt: 2,
      usage: { inputTokens: 1, outputTokens: 1, minutes: 0.01, actions: 1, costUsd: 0.025 },
    });
    const usage: Usage[] = [
      {
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 3,
        costUsd: 0.005,
        billingMode: "metered",
      },
      { inputTokens: 12, outputTokens: 4, billingMode: "metered", costUnknown: true },
    ];
    await Promise.all([
      store.recordClassifierUsage("run", usage),
      store.recordClassifierUsage("run", usage),
    ]);
    const saved = await store.getRun("run");
    expect(saved?.result?.usage).toMatchObject({
      inputTokens: 23,
      outputTokens: 7,
      cacheReadTokens: 3,
      actions: 1,
      costUnknown: true,
    });
    expect(saved?.result?.usage?.costUsd).toBeCloseTo(0.03);
    expect(saved?.result?.usage).not.toHaveProperty("e2bMinutes");
    expect(projectAttemptAudit(saved?.run.metadata, saved?.result?.usage)).toMatchObject({
      costUnknown: true,
      usage: [
        { role: "classifier", billing: "metered", costUsd: 0.005 },
        { role: "classifier", billing: "metered", costUnknownReason: "unpriced" },
      ],
    });
    await expect(store.recordClassifierUsage("run", usage.slice(1))).rejects.toThrow(
      "Conflicting immutable"
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
