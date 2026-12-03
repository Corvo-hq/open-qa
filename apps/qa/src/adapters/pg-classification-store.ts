import type { PoolClient } from "pg";
import type { ClassificationStore } from "@corvo/qa-engine";
import {
  classificationSchema,
  classificationLabelSchema,
  type Classification,
} from "@corvo/qa-engine/protocol";
import { QaDatabase, assertPostgresText, publicId } from "../db/database";
import { Conflict } from "../server/repository";

async function lockClassifiableRun(client: PoolClient, project: string, id: string) {
  publicId.parse(id);
  const { rows } = await client.query<{ verdict: string | null }>(
    "SELECT verdict FROM qa.runs WHERE project_id=$1 AND id=$2 FOR UPDATE",
    [project, id]
  );
  if (!rows[0] || !["failed", "error"].includes(rows[0].verdict ?? ""))
    throw new Conflict("Only failed/error runs can be classified");
}

async function writeClassification(
  client: PoolClient,
  project: string,
  id: string,
  value: Classification
) {
  await client.query(
    "UPDATE qa.runs SET classification=$3,metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{failureClassification}',$4::jsonb) WHERE project_id=$1 AND id=$2",
    [project, id, value.category, JSON.stringify(value)]
  );
}

export async function savePgClassificationInTransaction(
  client: PoolClient,
  project: string,
  id: string,
  value: Classification
) {
  const classification = classificationSchema.parse(value);
  assertPostgresText(classification);
  await lockClassifiableRun(client, project, id);
  const labels = await client.query(
    "SELECT 1 FROM qa.classification_labels WHERE project_id=$1 AND run_id=$2 LIMIT 1",
    [project, id]
  );
  if (!labels.rowCount) await writeClassification(client, project, id, classification);
}

export class PgClassificationStore implements ClassificationStore {
  constructor(
    private readonly db: QaDatabase,
    private readonly project: string,
    private readonly guard?: (client: PoolClient) => Promise<unknown>
  ) {
    publicId.parse(project);
  }
  private async read(client: Pick<PoolClient, "query">, id: string) {
    publicId.parse(id);
    const { rows } = await client.query<{
      classification: string | null;
      metadata: Record<string, unknown> | null;
    }>("SELECT classification,metadata FROM qa.runs WHERE project_id=$1 AND id=$2", [
      this.project,
      id,
    ]);
    if (!rows[0]) return undefined;
    const labels = await client.query(
      'SELECT category,reason,modified_by AS "modifiedBy",modified_at AS "modifiedAt",predicted FROM qa.classification_labels WHERE project_id=$1 AND run_id=$2 ORDER BY ordinal',
      [this.project, id]
    );
    const category = rows[0].classification;
    const metadata = rows[0].metadata?.failureClassification;
    return {
      classification: metadata
        ? classificationSchema.parse(metadata)
        : category
          ? classificationSchema.parse({
              category,
              confidence: 0,
              source: "fallback",
              reason: "Legacy classification",
            })
          : null,
      labels: labels.rows.map((row) => classificationLabelSchema.parse(row)),
    };
  }
  getClassification(id: string) {
    publicId.parse(id);
    return this.db.transaction(async (client) => {
      // Keep the effective value and its audit history in the same committed state.
      await client.query("SELECT id FROM qa.runs WHERE project_id=$1 AND id=$2 FOR SHARE", [
        this.project,
        id,
      ]);
      return this.read(client, id);
    });
  }
  async saveClassification(id: string, value: Classification) {
    await this.db.transaction(async (client) => {
      await this.guard?.(client);
      await savePgClassificationInTransaction(client, this.project, id, value);
    });
  }
  async labelClassification(
    id: string,
    input: { category: Classification["category"]; reason: string; modifiedBy: string }
  ) {
    assertPostgresText(input);
    return this.db.transaction(async (client) => {
      await lockClassifiableRun(client, this.project, id);
      const record = (await this.read(client, id))!;
      const label = classificationLabelSchema.parse({
        ...input,
        modifiedAt: Date.now(),
        predicted:
          record.classification?.source === "human"
            ? (record.labels[0]?.predicted ?? null)
            : record.classification,
      });
      await client.query(
        "INSERT INTO qa.classification_labels(project_id,run_id,ordinal,category,reason,modified_by,modified_at,predicted) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [
          this.project,
          id,
          record.labels.length + 1,
          label.category,
          label.reason,
          label.modifiedBy,
          label.modifiedAt,
          label.predicted,
        ]
      );
      const classification: Classification = {
        category: label.category,
        reason: label.reason,
        confidence: 1,
        source: "human",
      };
      await writeClassification(client, this.project, id, classification);
      return { classification, labels: [...record.labels, label] };
    });
  }
}
