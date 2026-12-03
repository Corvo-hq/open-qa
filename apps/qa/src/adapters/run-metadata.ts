import type { CreateRun } from "@corvo/qa-engine";
import { readExecutionSnapshot } from "@corvo/qa-engine/protocol";

export function assertNewRunMetadata(metadata: CreateRun["metadata"]): void {
  if (metadata?.failureClassification !== undefined)
    throw new Error("Set failure classification through the classification store");
  if (
    metadata?.executionSnapshot !== undefined &&
    readExecutionSnapshot(metadata.executionSnapshot).status !== "recorded"
  )
    throw new Error("Invalid execution snapshot");
}
