import type { JobOutcome } from "./queue";

export class JobExecutionError extends Error {
  constructor(
    readonly outcome: JobOutcome,
    cause: unknown
  ) {
    super("QA worker execution failed", { cause });
  }
}
