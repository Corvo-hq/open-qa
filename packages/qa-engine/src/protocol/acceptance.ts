import { z } from "zod";
import type { ResultTrace } from "./result-trace";

export const acceptanceIdSchema = z.string().trim().min(1);
export const acceptanceCriterionSchema = z.strictObject({
  id: acceptanceIdSchema,
  text: z.string().refine((value) => value.trim().length > 0, "expected nonblank text"),
  source: z.string().min(1).optional(),
});
export const acceptanceListSchema = z
  .array(acceptanceCriterionSchema)
  .superRefine((criteria, ctx) => {
    const ids = new Set<string>();
    criteria.forEach(({ id }, index) => {
      if (ids.has(id))
        ctx.addIssue({
          code: "custom",
          path: [index, "id"],
          message: `duplicate acceptance id "${id}"`,
        });
      ids.add(id);
    });
  });
export const coversSchema = z.array(acceptanceIdSchema);
export const flowTraceabilitySchema = z.strictObject({
  caseId: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
    .optional(),
  risk: z.string().trim().min(1).optional(),
  owner: z.string().trim().min(1).optional(),
});
export const acceptanceSnapshotSchema = z.strictObject({
  source: z.string().min(1),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  criteria: acceptanceListSchema,
  flows: z.array(z.strictObject({ flow: z.string().min(1), covers: coversSchema })),
});

export type AcceptanceCriterion = z.infer<typeof acceptanceCriterionSchema>;
export type AcceptanceSnapshot = z.infer<typeof acceptanceSnapshotSchema>;

export type AcceptanceStatus = "passed" | "failed" | "blocked" | "unexecuted" | "uncovered";

interface CoverageAttempt {
  attemptId: string;
  flow: string;
  trace?: ResultTrace;
  verdict?: string | null;
  reason?: string | null;
}

export function resultOutcome(
  verdict: string | null | undefined,
  outcome: ResultTrace["outcome"] | undefined,
  started?: boolean
): string {
  if (outcome === "expected-failure" && verdict === "failed") return outcome;
  if (outcome === "blocked" && verdict === "error") return outcome;
  if (outcome === "skipped" && (!verdict || verdict === "canceled")) return outcome;
  if (started === false || (outcome === "not-run" && (!verdict || verdict === "canceled")))
    return "not-run";
  return verdict ?? "unfinished";
}

function coverageStatus(outcome: string): Exclude<AcceptanceStatus, "uncovered"> {
  switch (outcome) {
    case "passed":
      return "passed";
    case "failed":
    case "expected-failure":
      return "failed";
    case "blocked":
      return "blocked";
    default:
      return "unexecuted";
  }
}

/** The scope is chosen by the caller. A suite revision is never evaluated against the current YAML. */
export function summarizeAcceptance(attempts: readonly CoverageAttempt[]) {
  const byId = new Map(attempts.map((item) => [item.attemptId, item]));
  const predecessor = (item: CoverageAttempt) => {
    const prior = byId.get(item.trace?.retryOf ?? "");
    return prior?.flow === item.flow && prior.trace?.projectId === item.trace?.projectId
      ? prior
      : undefined;
  };
  const superseded = new Set(attempts.map((item) => predecessor(item)?.attemptId));
  const suites = new Map<
    string,
    {
      projectId: string;
      source: string;
      revision: string;
      criteria: AcceptanceSnapshot["criteria"];
      declared: Map<string, Set<string>>;
      attempts: Map<
        string,
        {
          attemptId: string;
          flow: string;
          covers: string[];
          outcome: string;
          status: Exclude<AcceptanceStatus, "uncovered">;
          reason: string | null;
          owner: string | null;
        }
      >;
    }
  >();
  for (const item of attempts) {
    const trace = item.trace;
    const definition = trace?.acceptance ? trace : predecessor(item)?.trace;
    if (!trace || !definition?.acceptance) continue;
    const { projectId } = trace;
    const { source, revision, criteria, flows } = definition.acceptance;
    const key = JSON.stringify([projectId, source, revision]);
    let suite = suites.get(key);
    if (!suite) {
      suite = { projectId, source, revision, criteria, declared: new Map(), attempts: new Map() };
      suites.set(key, suite);
    }
    for (const { flow, covers } of flows) {
      const declarations = suite.declared.get(flow) ?? new Set<string>();
      for (const id of covers) declarations.add(id);
      suite.declared.set(flow, declarations);
    }
    if (superseded.has(item.attemptId)) continue;
    const outcome = resultOutcome(item.verdict, trace.outcome, trace.started);
    suite.attempts.set(item.attemptId, {
      attemptId: item.attemptId,
      flow: item.flow,
      covers: definition.covers ?? [],
      outcome,
      status: coverageStatus(outcome),
      reason: item.reason ?? null,
      owner: definition.traceability?.owner ?? null,
    });
  }
  return [...suites.entries()]
    .sort(([a], [b]) => order(a, b))
    .map(([, suite]) => ({
      projectId: suite.projectId,
      source: suite.source,
      revision: suite.revision,
      criteria: suite.criteria.map((criterion) => {
        const flows = [...suite.declared.entries()]
          .filter(([, covers]) => covers.has(criterion.id))
          .map(([flow]) => flow)
          .sort(order);
        const covered = [...suite.attempts.values()]
          .filter(({ covers }) => covers.includes(criterion.id))
          .sort((a, b) => order(a.attemptId, b.attemptId));
        const unexecutedFlows = flows.filter((flow) => !covered.some((item) => item.flow === flow));
        let status: AcceptanceStatus;
        if (!flows.length && !covered.length) status = "uncovered";
        else if (covered.some((item) => item.status === "failed")) status = "failed";
        else if (covered.some((item) => item.status === "blocked")) status = "blocked";
        else if (unexecutedFlows.length || covered.some((item) => item.status === "unexecuted"))
          status = "unexecuted";
        else status = "passed";
        return {
          ...criterion,
          status,
          coveringFlows: flows,
          unexecutedFlows,
          attempts: covered.map(({ covers: _covers, ...item }) => item),
        };
      }),
    }));
}

function order(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
