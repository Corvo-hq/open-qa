import { StaleLeaseError } from "@corvo/qa-engine";
import type { PoolClient } from "pg";
export interface LeaseFence {
  id: string;
  owner: string;
  epoch: string;
  runId: string;
}
export async function assertFence(
  client: PoolClient,
  project: string,
  fence: LeaseFence,
  runId = fence.runId
) {
  // Acquire the row first: checking the clock before a lock wait could revive an expired owner.
  await client.query("SELECT id FROM qa.leases WHERE project_id=$1 AND id=$2 FOR UPDATE", [
    project,
    fence.id,
  ]);
  const result = await client.query(
    `SELECT id FROM qa.leases WHERE project_id=$1 AND id=$2 AND owner=$3 AND epoch=$4
     AND run_id=$5 AND state='active' AND expires_at > clock_timestamp()`,
    [project, fence.id, fence.owner, fence.epoch, runId]
  );
  if (!result.rowCount) throw new StaleLeaseError();
}
