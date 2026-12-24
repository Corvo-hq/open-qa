import type { Usage } from "../protocol";
import type { JsonObject, JudgeResult, Verdict, ReviewEvidence, ReviewerResult } from "../protocol";

export interface LeaseSpec {
  runId: string;
  actor: string;
  // Legacy named resources; combined atomically with typed requests.
  resources: readonly string[];
  requests?: readonly { actor: string; kind: string; count?: number }[];
  timeoutMs?: number;
  ttlMs?: number;
}
export interface LeaseAllocation {
  actor: string;
  kind: string;
  resource: string;
  value: JsonObject;
}
export interface Lease {
  id: string;
  runId: string;
  actor: string;
  resources: JsonObject;
  allocations?: readonly LeaseAllocation[];
  expiresAt?: number;
}
export interface LeasePool {
  // Acquire the whole set atomically; never retain a partial set while waiting.
  // Typed requests wait up to timeoutMs (default 10 minutes), rejecting with lease-timeout.
  // Leases expire after ttlMs (default 1 hour). Holders must stop work by expiresAt.
  // Honor cancellation. Empty and named-only requests default to no waiting.
  // Adapters may use TTL reuse with idempotent stale release, or owner/epoch fencing:
  // fenced adapters reject stale release and quarantine expiry until stage cleanup is confirmed.
  // Callers must handle that adapter policy during teardown and schedule quarantine/recovery.
  // Releasing the same current lease twice is idempotent.
  acquire(spec: LeaseSpec, signal?: AbortSignal): Promise<Lease>;
  release(lease: Lease): Promise<void>;
}
export interface Judge {
  evaluate(
    condition: string,
    evidence: JsonObject,
    signal?: AbortSignal,
    onUsage?: (usage: Usage) => void
  ): Promise<JudgeResult>;
}
export interface BatchSummary {
  batchId: string;
  quarantined?: number;
  quarantineOverdue?: number;
  runs: readonly {
    runId: string;
    verdict: Verdict;
    errorReason?: "budget";
    reportUrl?: string;
    classification?: import("../protocol").Classification;
    flowOwner?: string;
    areaOwner?: string;
    flakyStreak?: number;
  }[];
}
export interface Notifier {
  notify(summary: BatchSummary): Promise<void>;
}
export interface Clock {
  /** Unix milliseconds. */
  now(): number;
  /**
   * Milliseconds from any fixed point, never set back. Times within a run use it when present;
   * without it, changing the system time during a run shifts them.
   */
  monotonic?(): number;
}
export interface IdGen {
  next(prefix: string): string;
}

export interface Reviewer {
  evaluate(
    evidence: ReviewEvidence,
    signal?: AbortSignal,
    onUsage?: (usage: Usage) => void
  ): Promise<ReviewerResult>;
}
