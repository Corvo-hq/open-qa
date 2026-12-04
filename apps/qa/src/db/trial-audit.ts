import type { Pool, PoolClient } from "pg";
import { assertPostgresText, publicId, type QaDatabase } from "./database";
import {
  trialGroupSchema,
  trialReceiptKey,
  trialReceiptSchema,
  type TrialAuditStore,
  type TrialGroup,
  type TrialReceipt,
} from "../trial-audit";

export class PgTrialAudit implements TrialAuditStore {
  constructor(
    private readonly db: QaDatabase,
    private readonly projectId: string
  ) {
    publicId.parse(projectId);
  }

  async create(input: TrialGroup) {
    const group = trialGroupSchema.parse(input);
    if (group.projectId !== this.projectId) throw new Error("Trial project mismatch");
    assertPostgresText(group);
    const result = await this.db.pool.query(
      "INSERT INTO qa.trial_groups(project_id,group_id,flow,started_at,document) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
      [group.projectId, group.groupId, group.flow, group.startedAt, JSON.stringify(group)]
    );
    if (!result.rowCount) {
      const { rowCount } = await this.db.pool.query(
        "SELECT 1 FROM qa.trial_groups WHERE project_id=$1 AND group_id=$2 AND document=$3::jsonb",
        [group.projectId, group.groupId, JSON.stringify(group)]
      );
      if (!rowCount) throw new Error("Conflicting immutable trial group");
    }
  }

  async append(groupId: string, input: TrialReceipt) {
    const receipt = trialReceiptSchema.parse(input);
    assertPostgresText(receipt);
    const { rows } = await this.db.pool.query<{ document: unknown }>(
      "SELECT document FROM qa.trial_groups WHERE project_id=$1 AND group_id=$2",
      [this.projectId, groupId]
    );
    if (!rows[0]) throw new Error("Trial group not found");
    const args = [
      this.projectId,
      groupId,
      trialReceiptKey(trialGroupSchema.parse(rows[0].document), receipt),
      JSON.stringify(receipt),
    ];
    const result = await this.db.pool.query(
      "INSERT INTO qa.trial_group_receipts(project_id,group_id,key,document) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      args
    );
    if (!result.rowCount) {
      const { rowCount } = await this.db.pool.query(
        "SELECT 1 FROM qa.trial_group_receipts WHERE project_id=$1 AND group_id=$2 AND key=$3 AND document=$4::jsonb",
        args
      );
      if (!rowCount) throw new Error("Conflicting immutable trial receipt");
    }
  }

  async list(flow?: string) {
    const { rows } = await this.db.pool.query<{ document: unknown }>(
      "SELECT document FROM qa.trial_groups WHERE project_id=$1 AND ($2::text IS NULL OR flow=$2) ORDER BY started_at DESC,group_id",
      [this.projectId, flow ?? null]
    );
    return rows.map(({ document }) => trialGroupSchema.parse(document));
  }

  get(groupId: string) {
    return readTrialHistory(this.db.pool, this.projectId, groupId);
  }
}

export async function readTrialHistory(
  client: Pool | PoolClient,
  projectId: string,
  groupId: string
) {
  const { rows } = await client.query<{ document: unknown; receipts: unknown[] }>(
    `SELECT document, COALESCE((SELECT jsonb_agg(document ORDER BY key) FROM qa.trial_group_receipts r
      WHERE r.project_id=g.project_id AND r.group_id=g.group_id), '[]'::jsonb) AS receipts
      FROM qa.trial_groups g WHERE project_id=$1 AND group_id=$2`,
    [projectId, groupId]
  );
  const row = rows[0];
  return (
    row && {
      group: trialGroupSchema.parse(row.document),
      receipts: row.receipts.map((receipt) => trialReceiptSchema.parse(receipt)),
    }
  );
}
