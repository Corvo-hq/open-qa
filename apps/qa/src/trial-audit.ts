import { z } from "zod";
import {
  jsonObjectSchema,
  millisecondsSchema,
  resultEvidenceSchema,
  resultOutcome,
  persistedResultTraceSchema,
  runUsageSchema,
  usageSchema,
  verdictSchema,
  type UsageModel,
} from "@corvo/qa-engine/protocol";
import { publicId } from "./public-id";
import { attemptAuditSchema } from "./attempt-audit";

export const trialGroupSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    groupId: z.string().min(1),
    projectId: publicId,
    batchId: publicId,
    caseId: z.string().min(1),
    flow: z.string().min(1),
    caseRevision: z.string().regex(/^[a-f0-9]{64}$/),
    target: z.string().min(1),
    targetRevision: z.string().nullable(),
    generation: z.number().int().nonnegative().nullable(),
    planned: z.number().int().min(1).max(100),
    startedAt: millisecondsSchema,
    environment: jsonObjectSchema,
    independent: z.boolean().optional(),
    quarantinePolicy: z
      .strictObject({
        expiresAfterHours: z.number().int().positive(),
        evidenceMaxAgeHours: z.number().int().positive(),
        minimumPassedTrials: z.number().int().positive(),
        flakyStreak: z.number().int().positive(),
      })
      .optional(),
  })
  .refine(
    ({ groupId, batchId, caseId, projectId }) =>
      groupId === `trial:${batchId}:${caseId}` && caseId.startsWith(`case:${projectId}:`)
  );

export const trialReceiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("attempt-started"), trace: persistedResultTraceSchema }),
  z.strictObject({
    kind: z.literal("attempt-finished"),
    attemptId: publicId,
    at: millisecondsSchema,
    verdict: verdictSchema,
    outcome: z.enum(["blocked", "skipped", "not-run", "expected-failure"]).optional(),
    usage: runUsageSchema.optional(),
    audit: attemptAuditSchema.optional(),
    observation: jsonObjectSchema.optional(),
    evidence: z.array(resultEvidenceSchema).optional(),
  }),
  z.strictObject({
    kind: z.literal("classifier-usage"),
    attemptId: publicId,
    usage: z.array(usageSchema).min(1),
  }),
  z.strictObject({
    kind: z.literal("trial-finished"),
    index: z.number().int().positive(),
    attemptId: publicId,
    quarantined: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("group-finished"),
    at: millisecondsSchema,
  }),
]);

export type TrialGroup = z.infer<typeof trialGroupSchema>;
export type TrialReceipt = z.infer<typeof trialReceiptSchema>;
export interface TrialHistory {
  group: TrialGroup;
  receipts: TrialReceipt[];
}

export interface TrialAuditStore {
  create(group: TrialGroup): Promise<void>;
  append(groupId: string, receipt: TrialReceipt): Promise<void>;
  list(flow?: string): Promise<TrialGroup[]>;
  get(groupId: string): Promise<TrialHistory | undefined>;
}

export function trialReceiptKey(group: TrialGroup, receipt: TrialReceipt): string {
  switch (receipt.kind) {
    case "attempt-started": {
      const { trace } = receipt;
      if (
        trace.trial?.groupId !== group.groupId ||
        trace.trial.count !== group.planned ||
        trace.trial.index > group.planned ||
        trace.projectId !== group.projectId ||
        trace.caseId !== group.caseId ||
        trace.caseRevision !== group.caseRevision ||
        trace.batchId !== group.batchId ||
        trace.target !== group.target ||
        trace.targetRevision !== group.targetRevision
      )
        throw new Error("Trial identity mismatch");
      return `start:${receipt.trace.attemptId}`;
    }
    case "attempt-finished":
      return `finish:${receipt.attemptId}`;
    case "classifier-usage":
      return `classifier-usage:${receipt.attemptId}`;
    case "trial-finished":
      return `trial:${receipt.index}`;
    case "group-finished":
      return "close";
  }
}

function conditionKey(value: unknown) {
  return JSON.stringify(value, (_name, entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return Object.fromEntries(
      Object.entries(entry).sort(([left], [right]) => left.localeCompare(right))
    );
  });
}

const included = new Set([
  "passed",
  "failed",
  "expected-failure",
  "blocked",
  "error",
  "inconclusive",
]);

function rate(outcomes: string[], comparable: boolean) {
  const samples = outcomes.filter((outcome) => included.has(outcome));
  const n = samples.length;
  const passed = samples.filter((outcome) => outcome === "passed").length;
  const fraction = n ? passed / n : null;
  let interval: { lower: number; upper: number } | null = null;
  if (fraction !== null && comparable) {
    const z = 1.959963984540054;
    const divisor = 1 + z ** 2 / n;
    const center = (fraction + z ** 2 / (2 * n)) / divisor;
    const halfWidth = (z * Math.sqrt((fraction * (1 - fraction) + z ** 2 / (4 * n)) / n)) / divisor;
    interval = { lower: Math.max(0, center - halfWidth), upper: Math.min(1, center + halfWidth) };
  }
  return { passed, n, fraction, interval };
}

export function summarizeTrial({ group, receipts }: TrialHistory) {
  const attempts = new Map<number, z.infer<typeof persistedResultTraceSchema>[]>();
  const results = new Map<string, Extract<TrialReceipt, { kind: "attempt-finished" }>>();
  const finals = new Map<number, Extract<TrialReceipt, { kind: "trial-finished" }>>();
  const classifier = new Map<string, Extract<TrialReceipt, { kind: "classifier-usage" }>>();
  let finishedAt: number | null = null;
  for (const receipt of receipts) {
    trialReceiptKey(group, receipt);
    switch (receipt.kind) {
      case "attempt-started": {
        const index = receipt.trace.trial!.index;
        if (!attempts.has(index)) attempts.set(index, []);
        attempts.get(index)!.push(receipt.trace);
        break;
      }
      case "attempt-finished":
        results.set(receipt.attemptId, receipt);
        break;
      case "classifier-usage":
        classifier.set(receipt.attemptId, receipt);
        break;
      case "trial-finished":
        finals.set(receipt.index, receipt);
        break;
      case "group-finished":
        finishedAt = receipt.at;
        break;
    }
  }
  const counts = {
    passed: 0,
    failed: 0,
    blocked: 0,
    error: 0,
    inconclusive: 0,
    canceled: 0,
    skipped: 0,
    pending: 0,
    notRun: 0,
  };
  const fingerprints = new Set<string>();
  const conditionKeys = new Map<string, Set<string>>();
  const observe = (scope: string, field: string, value: unknown) => {
    if (value === undefined || value === null) return;
    const slot = JSON.stringify([scope, field]);
    const keys = conditionKeys.get(slot) ?? new Set<string>();
    keys.add(conditionKey(value));
    conditionKeys.set(slot, keys);
  };
  const observeRole = (slot: string, billing: string | null, model?: UsageModel) => {
    observe(slot, "billing", billing);
    for (const [name, value] of Object.entries(model ?? {})) {
      if (
        name === "parameters" ||
        name === "deployment" ||
        name === "billingVersion" ||
        (name === "seed" && value === "unknown")
      )
        continue;
      observe(slot, name, value);
    }
    for (const [name, value] of Object.entries(model?.parameters ?? {}))
      if (name !== "imageFallback") observe(slot, `parameter:${name}`, value);
  };
  const trials = Array.from({ length: group.planned }, (_, offset) => {
    const index = offset + 1;
    const history = (attempts.get(index) ?? [])
      .sort((a, b) => a.attempt - b.attempt)
      .map((trace) => {
        fingerprints.add(
          JSON.stringify([trace.environmentFingerprint, trace.parameterFingerprint])
        );
        const result = results.get(trace.attemptId);
        for (const entry of result?.audit?.usage ?? [])
          observeRole(
            JSON.stringify([entry.role, entry.actor, entry.step]),
            entry.billing,
            entry.model
          );
        const classifierUsage = classifier.get(trace.attemptId)?.usage ?? [];
        for (const entry of classifierUsage)
          observeRole("classifier", entry.billingMode ?? null, entry.model);
        for (const [name, value] of Object.entries(result?.observation ?? {}))
          observe("execution", name, value);
        const environment = result?.audit?.environment;
        observe("stage", "imageTemplate", environment?.image.template);
        observe("stage", "imageDigest", environment?.image.digest);
        for (const { view, browser, device, viewport } of environment?.views ?? []) {
          observe(view, "browser", browser);
          observe(view, "device", device);
          observe(view, "viewport", viewport);
        }
        return {
          trace,
          result: result ?? null,
          classifierUsage,
          outcome: resultOutcome(result?.verdict, result?.outcome, trace.started),
        };
      });
    const final = finals.get(index);
    const last = history.at(-1);
    const completeChain = history.every(
      ({ trace, result }, position) =>
        result &&
        (!finishedAt || result.at <= finishedAt) &&
        result.at >= group.startedAt &&
        trace.attempt === position + 1 &&
        trace.executionId === history[0]?.trace.executionId &&
        trace.retryOf === (history[position - 1]?.trace.attemptId ?? null)
    );
    const outcome =
      final && last && completeChain && last.trace.attemptId === final.attemptId
        ? last.outcome
        : history.length || final
          ? "unfinished"
          : "not-run";
    const bucket =
      outcome === "expected-failure"
        ? "failed"
        : outcome === "not-run"
          ? "notRun"
          : outcome === "unfinished"
            ? "pending"
            : outcome;
    if (Object.hasOwn(counts, bucket)) counts[bucket as keyof typeof counts]++;
    return {
      index,
      executionId: history[0]?.trace.executionId ?? null,
      firstOutcome:
        history.find(({ trace }) => trace.attempt === 1)?.outcome ??
        (history.length ? "unfinished" : "not-run"),
      outcome,
      quarantined: final?.quarantined ?? null,
      attempts: history,
    };
  });
  const mixed = fingerprints.size > 1 || [...conditionKeys.values()].some((keys) => keys.size > 1);
  const comparable = fingerprints.size === 1 && !mixed && group.independent !== false;
  return {
    group,
    finishedAt,
    counts,
    completed: group.planned - counts.pending - counts.notRun,
    confidence: {
      method: "wilson",
      level: 0.95,
      comparable,
      mixed,
      assumptions: mixed
        ? "Recorded conditions differ across attempts."
        : group.independent === false
          ? "The group was declared dependent."
          : "Conditional on independent trials under the recorded conditions. Independence is unverified.",
    },
    first: rate(
      trials.map(({ firstOutcome }) => firstOutcome),
      comparable
    ),
    final: rate(
      trials.map(({ outcome }) => outcome),
      comparable
    ),
    trials,
  };
}

export function printTrial(
  summary: ReturnType<typeof summarizeTrial>,
  output: (line: string) => void
) {
  output(
    `Trial group ${summary.group.groupId} · ${summary.completed}/${summary.group.planned} completed · ${summary.counts.pending} pending · ${summary.counts.notRun} not run`
  );
  for (const [label, measure] of [
    ["First attempt", summary.first],
    ["Final", summary.final],
  ] as const) {
    const percentage =
      measure.fraction === null ? "unavailable" : `${(100 * measure.fraction).toFixed(1)}%`;
    const interval = measure.interval
      ? `${(100 * measure.interval.lower).toFixed(1)}–${(100 * measure.interval.upper).toFixed(1)}%`
      : "unavailable";
    output(
      `${label} · ${measure.passed}/${measure.n} passed (${percentage}) · 95% Wilson interval ${interval}`
    );
  }
  output(summary.confidence.assumptions);
}
