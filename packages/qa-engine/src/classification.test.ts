import { describe, expect, it, vi } from "vitest";
import { classifyFailure, classificationMetrics, type FailureContext } from "./classification";

const base: FailureContext = {
  infrastructureFailure: false,
  sameVersionRetryPassed: false,
  reviews: [
    {
      status: "completed",
      reason: "Reviewed",
      findings: [],
      checks: [
        {
          item: "do",
          actor: "user",
          step: "check",
          status: "pass",
          reason: "Followed",
          eventSeqs: [1],
          shots: [],
        },
        {
          item: "evidence",
          actor: "user",
          step: "check",
          status: "pass",
          reason: "Observed",
          eventSeqs: [1],
          shots: [],
        },
        {
          item: "wait",
          actor: "user",
          step: "check",
          status: "pass",
          reason: "Waited",
          eventSeqs: [1],
          shots: [],
        },
      ],
    },
  ],
  gitDiff: "Changed UI",
  failure: "Expected heading missing",
};
describe("failure classification", () => {
  const model = {
    classify: vi.fn(async () => ({
      category: "product-bug" as const,
      confidence: 0.95,
      reason: "Regression",
    })),
  };
  it.each(["error", "inconclusive", undefined] as const)(
    "classifies a budget interruption with verdict %s as env",
    async (verdict) => {
      const classify = vi.fn();
      expect(
        await classifyFailure(
          {
            ...base,
            errorReason: "budget",
            verdict,
            infrastructureFailure: true,
            sameVersionRetryPassed: true,
            reviews: [],
          },
          { classify }
        )
      ).toMatchObject({ category: "env", source: "rule", reason: "Run budget exhausted" });
      expect(classify).not.toHaveBeenCalled();
    }
  );
  it("keeps normal classification for failed actors after review exhausts the budget", async () => {
    const cases = [
      { context: base, category: "product-bug" },
      { context: { ...base, reviews: [] }, category: "agent" },
      {
        context: { ...base, reviews: [{ ...base.reviews[0]!, status: "incomplete" as const }] },
        category: "agent",
      },
      { context: { ...base, sameVersionRetryPassed: true }, category: "flaky" },
      { context: { ...base, infrastructureFailure: true }, category: "env" },
    ];
    for (const { context, category } of cases) {
      const outcome = { ...context, verdict: "failed" as const };
      const withoutBudget = await classifyFailure(outcome, model);
      expect(withoutBudget.category).toBe(category);
      expect(await classifyFailure({ ...outcome, errorReason: "budget" }, model)).toEqual(
        withoutBudget
      );
    }
  });
  it("uses infrastructure, retry and reviewer rules in order without calling the model", async () => {
    model.classify.mockClear();
    expect(
      (
        await classifyFailure(
          { ...base, infrastructureFailure: true, sameVersionRetryPassed: true },
          model
        )
      ).category
    ).toBe("env");
    expect(
      (await classifyFailure({ ...base, sameVersionRetryPassed: true, reviews: [] }, model))
        .category
    ).toBe("flaky");
    expect((await classifyFailure({ ...base, reviews: [] }, model)).category).toBe("agent");
    for (const item of ["do", "evidence", "wait"] as const) {
      const reviews = [
        {
          ...base.reviews[0]!,
          checks: base.reviews[0]!.checks.map((c) =>
            c.item === item ? { ...c, status: "fail" as const } : c
          ),
        },
      ];
      expect((await classifyFailure({ ...base, reviews }, model)).category).toBe("agent");
    }
    expect(model.classify).not.toHaveBeenCalled();
  });
  it("calls the model only after the rules and falls back conservatively", async () => {
    expect((await classifyFailure(base, model)).category).toBe("product-bug");
    expect(
      await classifyFailure(base, {
        classify: async () => ({ category: "product-bug", confidence: 0.79, reason: "Unsure" }),
      })
    ).toMatchObject({
      category: null,
      needsReview: true,
      rawPrediction: { category: "product-bug", confidence: 0.79 },
    });
    expect(
      (
        await classifyFailure(base, {
          classify: async () => {
            throw new Error("private");
          },
        })
      ).category
    ).toBeNull();
    expect(await classifyFailure({ ...base, gitDiff: null }, model)).toMatchObject({
      category: null,
      needsReview: true,
    });
  });
  it("sends grounded product mismatches to the model but retains agent failures in any step or batch", async () => {
    const review = structuredClone(base.reviews[0]!);
    const mismatch = review.checks.find((c) => c.item === "evidence")!;
    mismatch.status = "fail";
    mismatch.failureCause = "product-result";
    model.classify.mockClear();
    expect((await classifyFailure({ ...base, reviews: [review] }, model)).category).toBe(
      "product-bug"
    );
    expect(model.classify).toHaveBeenCalledOnce();
    for (const mode of [
      "wrong-action",
      "no-proof",
      "early-wait",
      "missing-peer",
      "duplicate",
      "other-step",
      "other-batch",
      "incomplete",
    ]) {
      const product = structuredClone(review);
      const bad = structuredClone(base.reviews[0]!);
      const reviews = [product];
      if (mode === "wrong-action") product.checks[0]!.status = "fail";
      if (mode === "no-proof") product.checks.find((c) => c.item === "evidence")!.eventSeqs = [];
      if (mode === "early-wait") product.checks.find((c) => c.item === "wait")!.status = "fail";
      if (mode === "missing-peer") product.checks.pop();
      if (mode === "duplicate") product.checks.push(structuredClone(product.checks[0]!));
      if (mode === "other-step")
        product.checks.push({ ...bad.checks[0]!, step: "second", status: "fail" });
      if (mode === "other-batch") {
        bad.checks[0]!.status = "fail";
        reviews.push(bad);
      }
      if (mode === "incomplete") product.status = "incomplete";
      model.classify.mockClear();
      expect((await classifyFailure({ ...base, reviews }, model)).category, mode).toBe("agent");
      expect(model.classify).not.toHaveBeenCalled();
    }
  });
  it("computes every class and leaves undefined precision/recall null", () => {
    const result = classificationMetrics([
      { expected: "env", predicted: "env" },
      { expected: "product-bug", predicted: "test-case" },
      { expected: "test-case", predicted: "product-bug" },
    ]);
    expect(result.env).toMatchObject({ precision: 1, recall: 1 });
    expect(result["product-bug"]).toMatchObject({ precision: 0, recall: 0 });
    expect(result.flaky).toMatchObject({ precision: null, recall: null });
  });
});
