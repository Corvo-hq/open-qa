import type { CreateRun, RunStore } from "@corvo/qa-engine";
import { PgRunStore } from "../adapters/pg-run-store";
import { assertNewRunMetadata } from "../adapters/run-metadata";
import { assertPostgresText } from "../db/database";
import type { EventObjects } from "../db/event-chunks";
import { lockJob, type JobToken, type PgJobQueue } from "./queue";

export function jobRunStore(queue: PgJobQueue, job: JobToken, objects: EventObjects): RunStore {
  const store = new PgRunStore(queue.db, job.projectId, objects, undefined, (client) =>
    lockJob(client, job)
  );
  return {
    async createRun(input: CreateRun) {
      if (input.id !== job.runId) throw new Error("Worker run ID mismatch");
      assertPostgresText(input);
      assertNewRunMetadata(input.metadata);
      await queue.db.transaction(async (client) => {
        await lockJob(client, job);
        const result = await client.query(
          `UPDATE qa.runs SET started_at=$3,metadata=COALESCE(metadata,'{}'::jsonb)||$4::jsonb,phase='running' WHERE project_id=$1 AND id=$2 AND phase='queued' AND verdict IS NULL AND flow=$5`,
          [
            job.projectId,
            job.runId,
            input.startedAt,
            JSON.stringify(input.metadata ?? {}),
            input.flow,
          ]
        );
        if (!result.rowCount) throw new Error("Worker run already started or flow changed");
      });
    },
    appendEvents: (id, events) => {
      if (id !== job.runId) throw new Error("Worker run ID mismatch");
      return store.appendEvents(id, events);
    },
    finishRun: (id, result) => {
      if (id !== job.runId) throw new Error("Worker run ID mismatch");
      return store.finishRun(id, result);
    },
    recordClassifierUsage: (id, samples) => {
      if (id !== job.runId) throw new Error("Worker run ID mismatch");
      return store.recordClassifierUsage(id, samples);
    },
  };
}
