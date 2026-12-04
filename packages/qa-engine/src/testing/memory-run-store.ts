import { withExecutionObservation, withExecutionBrowserViews } from "../execution-snapshot";
import type { CreateRun, FinishRun, RunStore } from "../ports";
import type { RunEvent } from "../protocol";

export interface StoredRun {
  run: CreateRun;
  events: RunEvent[];
  result?: FinishRun;
}
export class MemoryRunStore implements RunStore {
  private readonly runs = new Map<string, StoredRun>();
  async createRun(run: CreateRun): Promise<void> {
    if (this.runs.has(run.id)) throw new Error(`Run already exists: ${run.id}`);
    this.runs.set(run.id, { run: structuredClone(run), events: [] });
  }
  async appendEvents(runId: string, events: readonly RunEvent[]): Promise<void> {
    const stored = this.requireRun(runId);
    if (stored.result) throw new Error(`Run is finished: ${runId}`);
    let seq = stored.events.at(-1)?.seq ?? 0;
    let t = stored.events.at(-1)?.t ?? 0;
    for (const event of events) {
      if (!Number.isInteger(event.seq) || event.seq <= seq)
        throw new Error("Event sequence must increase");
      if (!Number.isFinite(event.t) || event.t < t) throw new Error("Event time must not decrease");
      seq = event.seq;
      t = event.t;
    }
    stored.events.push(...structuredClone(events));
  }
  async finishRun(runId: string, result: FinishRun): Promise<void> {
    const stored = this.requireRun(runId);
    if (stored.result) throw new Error(`Run is finished: ${runId}`);
    const { executionObservation, browserViews, ...outcome } = result;
    if (executionObservation)
      stored.run.metadata = withExecutionObservation(stored.run.metadata, executionObservation);
    stored.run.metadata = withExecutionBrowserViews(stored.run.metadata, browserViews);
    stored.result = structuredClone(outcome);
  }
  async listRuns(limit: number): Promise<StoredRun[]> {
    return [...this.runs.values()]
      .sort((a, b) => b.run.startedAt - a.run.startedAt || a.run.id.localeCompare(b.run.id))
      .slice(0, limit)
      .map((run) => structuredClone(run));
  }
  getRun(runId: string): StoredRun | undefined {
    const stored = this.runs.get(runId);
    return stored ? structuredClone(stored) : undefined;
  }
  private requireRun(runId: string): StoredRun {
    const stored = this.runs.get(runId);
    if (!stored) throw new Error(`Unknown run: ${runId}`);
    return stored;
  }
}
