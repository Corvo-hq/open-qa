import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { publicRunUsage } from "@corvo/qa-engine";
import {
  usageSchema,
  type JsonObject,
  type RunEvent,
  type RunUsage,
  type Usage,
} from "@corvo/qa-engine/protocol";

const judgeVerdict = z.enum(["passed", "failed", "inconclusive"]);
const outcomeReference = z.strictObject({
  eventSeq: z.number().int().positive(),
  type: z.string(),
  passed: z.boolean(),
});
const judgeEvidence = z.strictObject({
  eventSeq: z.number().int().positive(),
  actor: z.string().nullable(),
  step: z.string().nullable(),
  verdict: judgeVerdict,
  confidence: z.number().nullable(),
  reason: z.string(),
  rubricVersion: z.string().nullable(),
  rubricHash: z.string().nullable(),
  outcome: z.array(outcomeReference),
  reviewStatus: z.enum(["pending", "recorded", "deterministic"]),
});
export const judgeReviewSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventSeq: z.number().int().positive(),
  actor: z.string().min(1).max(200),
  dbUser: z.string().optional(),
  host: z.string().optional(),
  at: z.number().nonnegative(),
  reason: z.string().trim().min(1).max(500),
  verdict: judgeVerdict,
});
export type JudgeReview = z.infer<typeof judgeReviewSchema>;

const roleSchema = z.enum(["main", "heal", "judge", "reviewer", "classifier"]);
const usageEntrySchema = z.strictObject({
  role: roleSchema,
  actor: z.string().optional(),
  step: z.string().optional(),
  billing: z.enum(["subscription", "metered"]).nullable(),
  ...usageSchema.shape,
});
type UsageEntry = z.infer<typeof usageEntrySchema>;
export const attemptAuditSchema = z.strictObject({
  schemaVersion: z.literal(1),
  environment: z
    .strictObject({
      image: z.strictObject({ template: z.string().nullable(), digest: z.string().nullable() }),
      runtime: z.string().nullable(),
      views: z.array(
        z.strictObject({
          view: z.string(),
          browser: z.string().nullable(),
          viewport: z.strictObject({ width: z.number(), height: z.number() }).nullable(),
          device: z.string().nullable(),
        })
      ),
    })
    .optional(),
  usage: z.array(usageEntrySchema),
  judges: z.array(judgeEvidence),
  reviewer: z.array(
    z.strictObject({
      eventSeq: z.number().int().positive(),
      status: z.enum(["completed", "incomplete", "skipped"]),
      reason: z.string(),
      failureType: z.string().nullable(),
      rubricVersion: z.string().nullable(),
      rubricHash: z.string().nullable(),
    })
  ),
});
export type AttemptAudit = z.infer<typeof attemptAuditSchema>;

export function roleUsage(role: UsageEntry["role"], input: Usage): UsageEntry {
  const { billingMode, ...usage } = input;
  const { costUsd, costUnknown, ...rest } = usage;
  if (billingMode === "subscription")
    return {
      role,
      billing: billingMode,
      ...rest,
      costUnknownReason: rest.costUnknownReason ?? "subscription",
    };
  return {
    role,
    billing: billingMode ?? null,
    ...rest,
    ...(costUsd !== undefined && { costUsd }),
    ...(costUnknown || costUsd === undefined
      ? {
          costUnknown: true,
          costUnknownReason: usage.costUnknownReason ?? "unpriced",
        }
      : {}),
  };
}

const numberFields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
] as const;

export function combineRoleUsage(entries: readonly UsageEntry[]) {
  const groups = new Map<string, UsageEntry>();
  for (const entry of entries) {
    const key = JSON.stringify([
      entry.role,
      entry.actor ?? null,
      entry.step ?? null,
      entry.billing,
      entry.model ?? null,
      entry.costUnknownReason ?? null,
    ]);
    const prior = groups.get(key);
    if (!prior) {
      groups.set(key, { ...entry });
      continue;
    }
    for (const field of numberFields)
      if (entry[field] !== undefined) prior[field] = (prior[field] ?? 0) + entry[field];
    if (entry.costUnknown) prior.costUnknown = true;
  }
  const totals = [...groups.values()].map((entry) => ({
    ...entry,
    ...(entry.costUsd !== undefined && { costUsd: Number(entry.costUsd.toFixed(6)) }),
  }));
  // Persisted metadata is JSON, so omit explicitly undefined optional fields from adapters.
  return attemptAuditSchema.shape.usage.parse(JSON.parse(JSON.stringify(totals)));
}

export function addClassifierUsage(
  base: RunUsage | undefined,
  entries: readonly UsageEntry[]
): RunUsage | undefined {
  if (!entries.length) return base;
  const usage: RunUsage = base
    ? { ...base }
    : { inputTokens: 0, outputTokens: 0, actions: 0, minutes: 0 };
  for (const entry of entries) {
    for (const field of numberFields)
      if (entry[field] !== undefined) usage[field] = (usage[field] ?? 0) + entry[field];
    if (entry.costUnknown || entry.costUsd === undefined) usage.costUnknown = true;
  }
  return usage;
}

function stringField(source: JsonObject | undefined, name: string) {
  const value = source?.[name];
  return typeof value === "string" ? value : null;
}

export class AttemptAuditCapture {
  private readonly usage: UsageEntry[] = [];
  private readonly judges: AttemptAudit["judges"] = [];
  private readonly reviewer: AttemptAudit["reviewer"] = [];
  private readonly outcomes = new Map<
    string,
    { condition: string; receipt: z.infer<typeof outcomeReference> }[]
  >();

  recordUsage(role: UsageEntry["role"], usage: Usage, context: Pick<UsageEntry, "actor" | "step">) {
    this.usage.push({ ...roleUsage(role, usageSchema.parse(usage)), ...context });
  }

  record(events: readonly RunEvent[]) {
    for (const event of events) {
      if (event.kind === "expect_result" && /^(http|db)\./.test(event.condition.type)) {
        const key = JSON.stringify([event.actor, event.step]);
        const existing = this.outcomes.get(key) ?? [];
        existing.push({
          condition: JSON.stringify(event.condition),
          receipt: { eventSeq: event.seq, type: event.condition.type, passed: event.result.passed },
        });
        this.outcomes.set(key, existing);
      }
      if (event.kind === "judge_result" && event.by === "conductor") {
        const { result } = event;
        const outcome = this.outcomes.get(JSON.stringify([event.actor, event.step])) ?? [];
        const deterministic = event.result.evidence.source === "deterministic";
        const latest = new Map(outcome.map(({ condition, receipt }) => [condition, receipt]));
        this.judges.push({
          eventSeq: event.seq,
          actor: event.actor ?? null,
          step: event.step ?? null,
          verdict: result.verdict,
          confidence: result.confidence ?? null,
          reason: result.reason,
          rubricVersion: stringField(result.evidence, "rubricVersion"),
          rubricHash: stringField(result.evidence, "rubricHash"),
          outcome: outcome.map(({ receipt }) => receipt),
          reviewStatus: deterministic
            ? "deterministic"
            : result.verdict === "inconclusive" ||
                [...latest.values()].some(({ passed }) => passed !== (result.verdict === "passed"))
              ? "pending"
              : "recorded",
        });
      }
      if (event.kind === "reviewer_result" && event.by === "conductor")
        this.reviewer.push({
          eventSeq: event.seq,
          status: event.result.status,
          reason: event.result.reason,
          failureType: event.failureType ?? null,
          rubricVersion: stringField(event.result.evidence, "rubricVersion"),
          rubricHash: stringField(event.result.evidence, "rubricHash"),
        });
    }
  }

  document(): AttemptAudit {
    const pending = this.reviewer.some(
      ({ status, failureType }) => status === "incomplete" || failureType === "agent"
    );
    return {
      schemaVersion: 1,
      usage: combineRoleUsage(this.usage),
      reviewer: this.reviewer,
      judges: this.judges.map((judge) =>
        pending && judge.reviewStatus === "recorded" ? { ...judge, reviewStatus: "pending" } : judge
      ),
    };
  }
}

export function projectAttemptAudit(
  metadata: JsonObject | undefined,
  usage?: RunUsage,
  reviews: readonly JudgeReview[] = []
) {
  const audit = attemptAuditSchema.safeParse(metadata?.attemptAudit);
  if (!audit.success) return null;
  return {
    ...audit.data,
    knownCostUsd: (usage && publicRunUsage(usage).costUsd) ?? null,
    costUnknown:
      !!usage?.costUnknown ||
      usage?.costUsd === undefined ||
      audit.data.usage.some((entry) => entry.billing === "subscription" || entry.costUnknown),
    roles: Object.fromEntries(
      roleSchema.options.map((role) => [
        role,
        audit.data.usage.some((entry) => entry.role === role) ? "recorded" : "no-usage-recorded",
      ])
    ),
    judges: audit.data.judges.map((judge) => {
      const decisions = reviews
        .filter((review) => review.eventSeq === judge.eventSeq)
        .sort((a, b) => a.at - b.at);
      return {
        ...judge,
        reviews: decisions,
        effectiveVerdict: decisions.at(-1)?.verdict ?? judge.verdict,
        reviewStatus: decisions.length ? "reviewed" : judge.reviewStatus,
      };
    }),
  };
}

export function classifierAuditUpdate(
  metadata: JsonObject | undefined,
  base: RunUsage | undefined,
  samples: readonly Usage[]
) {
  const parsed = attemptAuditSchema.safeParse(metadata?.attemptAudit);
  const audit: AttemptAudit = parsed.success
    ? parsed.data
    : { schemaVersion: 1, usage: [], judges: [], reviewer: [] };
  const classifier = combineRoleUsage(
    samples.map((sample) => roleUsage("classifier", usageSchema.parse(sample)))
  );
  const existing = audit.usage.filter(({ role }) => role === "classifier");
  if (existing.length) {
    if (!isDeepStrictEqual(existing, classifier))
      throw new Error("Conflicting immutable classifier usage");
    return;
  }
  return {
    metadata: { ...metadata, attemptAudit: { ...audit, usage: [...audit.usage, ...classifier] } },
    usage: addClassifierUsage(
      base,
      samples.map((sample) => roleUsage("classifier", sample))
    ),
  };
}
