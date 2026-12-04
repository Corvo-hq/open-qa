import type { Classification, FailureCategory, TaxonomyIdentity, Verdict } from "./protocol";
import { z } from "zod";

const auditText = z.string().trim().min(1).max(500);
export const quarantinePolicySchema = z.strictObject({
  flakyStreak: z.number().int().min(1).max(100).default(3),
  expiresAfterHours: z
    .number()
    .int()
    .positive()
    .max(24 * 365)
    .default(24 * 30),
  evidenceMaxAgeHours: z
    .number()
    .int()
    .positive()
    .max(24 * 365)
    .default(24 * 7),
  minimumPassedTrials: z.number().int().min(1).max(100).default(3),
  releaseActors: z.array(auditText).default([]),
  flows: z
    .record(
      auditText,
      z.strictObject({
        owner: auditText.optional(),
        reason: auditText.optional(),
        fixIssue: z
          .url({ protocol: /^https?$/ })
          .max(2048)
          .optional(),
      })
    )
    .default({}),
});
export type QuarantinePolicy = z.output<typeof quarantinePolicySchema>;

export interface QuarantineRelease {
  generation: number;
  groupId: string;
  actor: string;
  reason?: string;
  policy: QuarantinePolicy;
  caseId?: string;
  revision?: string;
  targetRevision?: string | null;
}
export type QuarantineReleaseResult =
  | { ok: true; status: FlowStatus }
  | { ok: false; reason: string };

export const FLOW_LIFECYCLE = ["draft", "review", "active", "quarantined", "retired"] as const;
export type FlowLifecycle = (typeof FLOW_LIFECYCLE)[number];
export type FlowTrigger = "manual" | "suite";

export interface FlowState {
  status: FlowLifecycle;
  flakyStreak: number;
}
/** Only a finished run of a known flow file has a replay worth reviewing; error runs often have none. */
export function isFirstRun(verdict: Verdict, revision: string | undefined): boolean {
  return !!revision && verdict !== "canceled" && verdict !== "error";
}
export function nextFlowStatus(
  current: FlowState,
  verdict: Verdict,
  category: FailureCategory | null,
  revision?: string,
  flakiness?: Classification["flakiness"],
  threshold = 3
): FlowState {
  if (verdict === "canceled" || current.status === "retired") return current;
  if (current.status === "draft" || current.status === "review")
    return isFirstRun(verdict, revision) ? { status: "review", flakyStreak: 0 } : current;
  // Historical records predate the flakiness axis and carry retry evidence in the category.
  const observed = flakiness === undefined ? category === "flaky" : flakiness === "observed";
  const flakyStreak = observed ? current.flakyStreak + 1 : 0;
  return {
    status: current.status === "quarantined" || flakyStreak >= threshold ? "quarantined" : "active",
    flakyStreak,
  };
}

export interface FirstRun {
  runId: string;
  revision: string | null;
  at: number;
}
type LifecycleRecord = { status: FlowLifecycle; firstRun: Pick<FirstRun, "revision"> | null };

/** A flow without a record, or a reviewed flow whose definition changed since its first run, is a draft. */
export function lifecycleOf(record: LifecycleRecord | undefined, revision: string): FlowLifecycle {
  if (!record) return "draft";
  if (record.status === "review" && record.firstRun?.revision !== revision) return "draft";
  return record.status;
}
export function runsOn(status: FlowLifecycle, trigger: FlowTrigger): boolean {
  if (status === "retired") return false;
  return trigger === "manual" || status === "active" || status === "quarantined";
}
export function acceptance(
  record: LifecycleRecord | undefined,
  revision: string
): { ok: true } | { ok: false; reason: Exclude<FlowLifecycle, "review"> | "changed" } {
  if (!record) return { ok: false, reason: "draft" };
  if (record.status !== "review") return { ok: false, reason: record.status };
  if (record.firstRun?.revision !== revision) return { ok: false, reason: "changed" };
  return { ok: true };
}
export function canRetire(status: FlowLifecycle): boolean {
  return status === "active" || status === "quarantined";
}

export interface RepeatResult {
  startedAt: number;
  finishedAt: number;
  target: string;
  requested: number;
  runs: {
    runId: string;
    verdict: Verdict;
    category: FailureCategory | null;
    taxonomy?: TaxonomyIdentity;
  }[];
}
export interface FlowStatus extends FlowState {
  flow: string;
  owner: string | null;
  latestRepeat: RepeatResult | null;
  firstRun: FirstRun | null;
  acceptedAt: number | null;
  acceptedBy: string | null;
  retiredAt: number | null;
  generation?: number;
  quarantineDeadline?: { expiresAt: number; overdue: boolean };
}
export interface FlowStatusStore {
  get(flow: string): Promise<FlowStatus | undefined>;
  list(): Promise<FlowStatus[]>;
  record(input: {
    flow: string;
    executionId: string;
    verdict: Verdict;
    category: FailureCategory | null;
    flakiness?: Classification["flakiness"];
    owner?: string;
    revision?: string;
    quarantine?: {
      policy?: QuarantinePolicy;
      caseId?: string;
      target?: string | null;
    };
  }): Promise<{ quarantined: boolean; status?: FlowLifecycle }>;
  saveRepeat(flow: string, result: RepeatResult): Promise<void>;
  release?(flow: string, input: QuarantineRelease): Promise<QuarantineReleaseResult>;
}
export interface FlowLifecycleStore {
  get(flow: string): Promise<FlowStatus | undefined>;
  states(flows: readonly string[]): Promise<Map<string, FlowStatus>>;
  accept(
    flow: string,
    input: { revision: string; by: string }
  ): Promise<
    | { ok: true; status: FlowStatus }
    | { ok: false; reason: Exclude<FlowLifecycle, "review"> | "changed" }
  >;
  retire(
    flow: string
  ): Promise<{ ok: true; status: FlowStatus } | { ok: false; reason: FlowLifecycle }>;
  baseline(flows: readonly string[], by: string): Promise<string[]>;
}
