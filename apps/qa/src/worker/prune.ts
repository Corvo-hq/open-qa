import { pruneQaSandboxes } from "../adapters/e2b-prune";
import type { QaE2bClient } from "../adapters/e2b-client";
import type { PgJobQueue } from "./queue";

export function createWorkerPruner(queue: PgJobQueue, client: QaE2bClient) {
  return async () => {
    for (const projectId of queue.projects) {
      const result = await pruneQaSandboxes({
        client,
        projectId,
        isFinished: async (runId, batchId) => {
          const result = await queue.db.pool.query(
            `SELECT r.id FROM qa.runs r JOIN qa.jobs j ON j.project_id=r.project_id AND j.run_id=r.id WHERE r.project_id=$1 AND r.id=$2 AND r.batch_id=$3 AND r.verdict IS NOT NULL AND j.state IN ('done','lost')`,
            [projectId, runId, batchId]
          );
          return !!result.rowCount;
        },
      });
      if (result.failed) throw new Error("QA orphan sandbox cleanup incomplete");
    }
  };
}
