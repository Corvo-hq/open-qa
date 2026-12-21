import { readResultTrace, withResultDetails } from "@corvo/qa-engine/protocol";
import { Validator, type Schema } from "@cfworker/json-schema";
import { describe, expect, it } from "vitest";
import schema from "../../fixtures/ctrf/ctrf-0.3.0.schema.json" with { type: "json" };
import { buildResultTrace } from "../result-trace";
import { buildCtrfReport, selectReportAttempts, type ReportAttempt } from "./ctrf";

const digest = "a".repeat(64);
const flows = {
  billing: ["charge"],
  sync: ["sync"],
  export: ["export"],
  search: ["search"],
  limits: ["limits"],
};
const acceptance = {
  source: "checkout/_suite.yaml",
  revision: digest,
  criteria: ["charge", "sync", "export", "search", "limits", "manual"].map((id) => ({
    id,
    text: `Full text for ${id}`,
    ...(id === "manual" && { source: "urn:example:manual" }),
  })),
  flows: Object.entries(flows).map(([flow, covers]) => ({ flow, covers })),
};
const context = {
  ci: { pipeline: "release", task: "test", runUrl: "https://ci.example.test/runs/42" },
  correlation: { traceId: "a".repeat(32), requestId: "r42" },
  build: { id: "build-42" },
  productPr: {
    url: "https://vcs.example.test/product/42",
    base: "main",
    head: "feature",
    revision: "b".repeat(40),
  },
  qa: { issue: "https://tracker.example.test/qa/42" },
  defects: [{ url: "https://tracker.example.test/defect/42", acceptance: ["charge"] }],
};
function row(input: {
  id: string;
  flow: keyof typeof flows;
  verdict?: "passed" | "failed" | "error" | "canceled";
  reason?: string;
  outcome?: "blocked" | "skipped" | "expected-failure";
  retryOf?: string;
  shotMasked?: boolean;
  device?: string;
  target?: string;
  targetRevision?: string;
  trial?: number;
  started?: boolean;
  caseId?: string;
  batchId?: string;
  projectId?: string;
}): ReportAttempt {
  const resultTrace = buildResultTrace({
    projectId: input.projectId ?? "store",
    attemptId: input.id,
    flow: input.flow,
    plan: {
      acceptance,
      covers: flows[input.flow],
      traceability: { owner: "QA", risk: "high", caseId: input.caseId },
    },
    caseRevision: digest,
    parameters: { device: input.device },
    context,
    batchId: input.batchId ?? "batch-42",
    retryOf: input.retryOf,
    trial: input.trial ? { groupId: "trial:batch-42", index: input.trial, count: 2 } : null,
    target: input.target,
    targetRevision: input.targetRevision ?? "b".repeat(40),
    started: input.started,
  });

  return {
    run: {
      id: input.id,
      flow: input.flow,
      startedAt: 1_000,
      metadata: {
        resultTrace: {
          ...resultTrace,
          ...(input.outcome && { outcome: input.outcome }),
          evidence: [
            {
              path: "stage/failure.png",
              shotMasked: input.shotMasked ?? true,
              actor: "visitor",
              view: "visitor.web",
              step: "buy",
              eventSeq: 9,
            },
          ],
        },
        artifactScan: { status: "passed", files: { "stage/failure.png": digest }, findings: [] },
      },
    },
    ...(input.verdict && {
      result: { verdict: input.verdict, reason: input.reason, finishedAt: 2_000 },
    }),
    findings: [
      {
        actor: "visitor",
        step: "buy",
        category: "scope",
        severity: "high",
        description: "Unexpected site navigation",
        shots: [],
        eventSeqs: [9],
      },
    ],
  };
}

describe("CTRF 0.3.0", () => {
  it("resolves pre-worker case IDs using only unambiguous definitions from the same project, batch and flow", () => {
    const queued: ReportAttempt = {
      run: {
        id: "queued",
        flow: "billing",
        startedAt: 1_000,
        metadata: {
          resultTrace: buildResultTrace({
            projectId: "store",
            flow: "billing",
            attemptId: "queued",
            batchId: "batch-42",
            started: false,
            parameters: {},
          }),
        },
      },
      result: { verdict: "canceled", reason: "Stopped before preparation", finishedAt: 1_500 },
    };
    const prepared = row({
      id: "ready",
      flow: "billing",
      caseId: "charge-card",
      verdict: "passed",
    });
    const batch = buildCtrfReport([queued, prepared], { id: "batch-42" });
    expect(batch.results.summary.extra.openQa.uniqueCases).toBe(1);
    expect(batch.results.tests.map(({ testId }) => testId)).toEqual([
      "case:store:charge-card",
      "case:store:charge-card",
    ]);

    const single = (relatedAttempts: ReportAttempt[]) =>
      buildCtrfReport([queued], { id: "queued", relatedAttempts }).results.tests;
    expect(single([prepared])).toMatchObject([
      {
        testId: "case:store:charge-card",
        status: "pending",
        extra: {
          openQa: {
            caseId: "case:store:charge-card",
            caseRevision: null,
            acceptanceSuite: null,
            rawVerdict: "canceled",
            outcome: "not-run",
          },
        },
      },
    ]);
    expect(
      single([
        row({ id: "old", flow: "billing", caseId: "old", batchId: "batch-41" }),
        row({ id: "foreign", flow: "billing", caseId: "foreign", projectId: "other" }),
        row({ id: "different", flow: "export", caseId: "different" }),
      ])[0].testId
    ).toBe("case:store:billing");
    expect(single([prepared, row({ id: "conflict", flow: "billing" })])[0].testId).toBe(
      "case:store:billing"
    );
  });

  it("validates a deterministic batch and preserves the first attempt across devices, targets and retries", () => {
    const runs = [
      row({
        id: "one",
        shotMasked: false,
        flow: "billing",
        device: "desktop",
        target: "staging",
        trial: 1,
        verdict: "failed",
        reason: "Total missing",
      }),
      row({
        id: "retry",
        flow: "billing",
        device: "desktop",
        target: "staging",
        trial: 1,
        verdict: "passed",
        retryOf: "one",
      }),
      row({
        id: "two",
        flow: "billing",
        device: "mobile",
        target: "preview",
        trial: 2,
        verdict: "passed",
      }),
      row({
        id: "blocking",
        flow: "sync",
        verdict: "error",
        reason: "Service denied access",
        outcome: "blocked",
      }),
      row({ id: "skipped", flow: "export", verdict: "canceled", outcome: "skipped" }),
      row({ id: "failed", flow: "search", verdict: "failed", reason: "Could not find the item" }),
    ];
    const build = (input: ReportAttempt[]) =>
      buildCtrfReport(selectReportAttempts(input, "batch-42", true), { id: "batch-42" });
    const report = build(runs);
    expect(report.extra.openQa.schemaVersion).toBe(3);
    const validation = new Validator(schema as Schema, "7").validate(
      JSON.parse(JSON.stringify(report))
    );
    expect(validation.errors).toEqual([]);
    expect(JSON.stringify(report)).toEqual(JSON.stringify(build([...runs].reverse())));
    expect(report.results.summary).toMatchObject({
      tests: 5,
      passed: 2,
      failed: 1,
      other: 1,
      skipped: 1,
      extra: { openQa: { uniqueCases: 4 } },
    });
    const billing = report.results.tests.filter(({ name }) => name === "billing");
    expect(billing.map(({ testId }) => testId)).toEqual([
      "case:store:billing",
      "case:store:billing",
    ]);
    expect(billing.map(({ executionId }) => executionId)).toEqual([
      "execution:one",
      "execution:two",
    ]);
    expect(billing[1]).toMatchObject({
      attachments: [{ extra: { openQa: { shotMasked: true } } }],
    });
    expect(billing[0]).toMatchObject({
      device: "desktop",
      flaky: true,
      retries: 1,
      retryAttempts: [
        {
          attemptId: "one",
          attempt: 1,
          status: "failed",
          message: "Total missing",
          attachments: [
            {
              path: "runs/one/stage/failure.png",
              contentType: "image/png",
              extra: {
                openQa: {
                  sha256: digest,
                  shotMasked: false,
                  context: { actor: "visitor", view: "visitor.web", step: "buy", eventSeq: 9 },
                },
              },
            },
          ],
          extra: {
            openQa: {
              findings: [{ id: "finding:one:1", evidence: ["runs/one/stage/failure.png"] }],
            },
          },
        },
      ],
      extra: {
        openQa: {
          target: "staging",
          trial: { index: 1 },
          qa: { issue: context.qa.issue, pr: null },
          correlation: { span_id: null },
        },
      },
    });
    expect(billing[1].extra.openQa.target).toBe("preview");
    expect(billing[1].extra.openQa.parameterFingerprint).not.toBe(
      billing[0].extra.openQa.parameterFingerprint
    );
    expect(report.extra.openQa.acceptance[0].criteria.map(({ status }) => status)).toEqual([
      "passed",
      "blocked",
      "unexecuted",
      "failed",
      "unexecuted",
      "uncovered",
    ]);
  });

  it("keeps a failed predecessor when the target revision changes before a successful retry", () => {
    const report = buildCtrfReport(
      [
        row({ id: "first", flow: "billing", verdict: "failed" }),
        row({
          id: "last",
          flow: "billing",
          verdict: "passed",
          retryOf: "first",
          targetRevision: "c".repeat(40),
        }),
      ],
      { id: "batch-42" }
    );
    expect(report.results.tests[0]).toMatchObject({
      status: "passed",
      retryAttempts: [{ status: "failed" }],
    });
    expect(report.results.tests[0].flaky).toBeUndefined();
  });

  it("makes legacy and unsupported metadata visible without inventing context or a pass", () => {
    const legacy: ReportAttempt = {
      run: { id: "old", flow: "old", startedAt: 1 },
      result: { verdict: "error", finishedAt: 2, reason: "Broken" },
    };
    const future: ReportAttempt = {
      run: {
        id: "future",
        flow: "old",
        startedAt: 1,
        metadata: { resultTrace: { schemaVersion: 22 } },
      },
    };
    const queued = row({ id: "queued", flow: "export", verdict: "error", started: false });
    const report = buildCtrfReport([legacy, future, queued], { id: "all" });
    expect(report.results.tests).toMatchObject([
      {
        status: "pending",
        extra: { openQa: { traceStatus: "unsupported", traceSchemaVersion: 22, caseId: null } },
      },
      {
        status: "other",
        extra: {
          openQa: {
            traceStatus: "not-recorded",
            rawVerdict: "error",
            correlation: { trace_id: null },
          },
        },
      },
      {
        status: "pending",
        extra: {
          openQa: {
            outcome: "not-run",
            rawVerdict: "error",
            startedAt: null,
            finishedAt: 2_000,
            durationMs: null,
          },
        },
      },
    ]);
  });
});

it("writes v2 trace evidence and reads or completes earlier runs", () => {
  const current = buildResultTrace({
    projectId: "store",
    attemptId: "one",
    flow: "billing",
    parameters: {},
  });
  expect(current.schemaVersion).toBe(2);
  const legacy = { ...current, schemaVersion: 1 };
  expect(readResultTrace(legacy)).toEqual({ status: "recorded", trace: legacy });
  expect(withResultDetails({ resultTrace: legacy }, { evidence: [] })).toMatchObject({
    resultTrace: { schemaVersion: 2, evidence: [] },
  });
  expect(readResultTrace({ ...current, schemaVersion: 3 })).toEqual({
    status: "unsupported",
    schemaVersion: 3,
  });
});
