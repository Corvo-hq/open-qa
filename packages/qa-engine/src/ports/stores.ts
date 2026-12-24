import type { ExecutionObservation } from "../execution-snapshot";
import type {
  Artifact,
  JsonObject,
  RunEvent,
  Verdict,
  Finding,
  RunUsage,
  Usage,
  ResultEvidence,
  ObservedWebView,
} from "../protocol";

export interface CreateRun {
  id: string;
  flow: string;
  startedAt: number;
  metadata?: JsonObject;
}
export interface FinishRun {
  usage?: RunUsage;
  errorReason?: "budget";
  outcome?: "blocked";
  evidence?: ResultEvidence[];
  findings?: Finding[];
  // Merge measured conditions into the existing snapshot at the finish commit point.
  executionObservation?: ExecutionObservation;
  browserViews?: ObservedWebView[];
  attemptAudit?: JsonObject;
  verdict: Verdict;
  finishedAt: number;
  reason?: string;
}
/** Project-scoped, newest-first metadata only; no event/artifact reads are required. */
export interface RunHistory {
  listRuns(
    limit: number
  ): Promise<readonly { run: CreateRun; result?: Pick<FinishRun, "verdict"> }[]>;
}
export interface ModelBudgetSummary {
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  blockedRequests: number;
}
export interface RunStore {
  recordBudget?(runId: string, summary: ModelBudgetSummary): Promise<void>;
  recentUsage?(flow: string): Promise<readonly RunUsage[]>;
  // Optional on write-only stores; assembly may instead inject a separate RunHistory.
  listRuns?: RunHistory["listRuns"];
  createRun(run: CreateRun): Promise<void>;
  // Append atomically; reject duplicate/decreasing seq, decreasing t and writes after finishRun.
  appendEvents(runId: string, events: readonly RunEvent[]): Promise<void>;
  finishRun(runId: string, result: FinishRun): Promise<void>;
  recordClassifierUsage?(runId: string, samples: readonly Usage[]): Promise<void>;
}
export interface ArtifactStore {
  put(runId: string, artifact: Artifact, data: Uint8Array): Promise<void>;
  signedUrl(runId: string, path: string, expiresInMs: number): Promise<string>;
}
