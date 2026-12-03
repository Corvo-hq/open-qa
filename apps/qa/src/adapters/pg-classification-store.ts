import type { PoolClient } from "pg";
import { z } from "zod";
import {
  ClassificationRegistryError,
  loadClassificationRegistry,
  type ClassificationStore,
  type ProjectClassificationRegistry,
} from "@corvo/qa-engine";
import {
  classificationSchema,
  classificationLabelSchema,
  type Classification,
  type ClassificationCorrection,
  readClassification,
} from "@corvo/qa-engine/protocol";
import { QaDatabase, assertPostgresText, publicId } from "../db/database";
import { Conflict } from "../server/repository";
import { classificationCorrection, validateClassificationWrite } from "./classification-write";

const { taxonomy, origin, cause, flakiness } = classificationLabelSchema.shape;
const labelDetailsSchema = z.object({ taxonomy, origin, cause, flakiness });

async function lockClassifiableRun(client: PoolClient, project: string, id: string) {
  publicId.parse(id);
  const { rows } = await client.query<{ verdict: string | null; previous: unknown }>(
    "SELECT verdict,metadata->'failureClassification' AS previous FROM qa.runs WHERE project_id=$1 AND id=$2 FOR UPDATE",
    [project, id]
  );
  if (!rows[0] || !["failed", "error"].includes(rows[0].verdict ?? ""))
    throw new Conflict("Only failed/error runs can be classified");
  return readClassification(rows[0].previous);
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
  scope: ProjectClassificationRegistry,
  id: string,
  value: Classification,
  preservePrediction = false
) {
  const project = scope.project;
  const classification = validateClassificationWrite(scope, value);
  assertPostgresText(classification);
  const previous = await lockClassifiableRun(client, project, id);
  const labels = await client.query(
    "SELECT 1 FROM qa.classification_labels WHERE project_id=$1 AND run_id=$2 LIMIT 1",
    [project, id]
  );
  if (labels.rowCount) return;
  if (preservePrediction && previous) {
    classification.rawPrediction =
      previous.rawPrediction ??
      (previous.source === "model"
        ? {
            category: previous.category,
            confidence: previous.confidence,
            reason: previous.reason,
            origin: previous.origin,
            cause: previous.cause,
            modelVersion: previous.classifierVersion,
          }
        : undefined);
  }
  await writeClassification(client, project, id, classification);
}

export class PgClassificationStore implements ClassificationStore {
  constructor(
    private readonly db: QaDatabase,
    private readonly project: string,
    private readonly guard?: (client: PoolClient) => Promise<unknown>,
    private readonly scope: ProjectClassificationRegistry | null = loadClassificationRegistry().findProject(
      project
    ) ?? null
  ) {
    publicId.parse(project);
    if (scope && scope.project !== project) throw new Error("Classification project mismatch");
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
      'SELECT category,reason,modified_by AS "modifiedBy",modified_at AS "modifiedAt",predicted,details FROM qa.classification_labels WHERE project_id=$1 AND run_id=$2 ORDER BY ordinal',
      [this.project, id]
    );
    const category = rows[0].classification;
    const metadata = readClassification(rows[0].metadata?.failureClassification);
    return {
      classification:
        metadata ??
        (category
          ? classificationSchema.parse({
              category,
              confidence: 0,
              source: "fallback",
              reason: "Legacy classification",
            })
          : null),
      labels: labels.rows.map(({ details, ...row }) => {
        const parsed = labelDetailsSchema.safeParse(details);
        return classificationLabelSchema.parse({ ...(parsed.success ? parsed.data : {}), ...row });
      }),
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
    const scope = this.scope;
    if (!scope) throw new ClassificationRegistryError("Project has no classification taxonomy");
    await this.db.transaction(async (client) => {
      await this.guard?.(client);
      await savePgClassificationInTransaction(client, scope, id, value);
    });
  }
  async labelClassification(id: string, input: ClassificationCorrection) {
    const scope = this.scope;
    if (!scope) throw new ClassificationRegistryError("Project has no classification taxonomy");
    assertPostgresText(input);
    return this.db.transaction(async (client) => {
      await lockClassifiableRun(client, this.project, id);
      const record = (await this.read(client, id))!;
      const { label, classification } = classificationCorrection(
        scope,
        input,
        record.classification?.source === "human"
          ? (record.labels[0]?.predicted ?? null)
          : record.classification
      );
      await client.query(
        "INSERT INTO qa.classification_labels(project_id,run_id,ordinal,category,reason,modified_by,modified_at,predicted,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [
          this.project,
          id,
          record.labels.length + 1,
          label.category,
          label.reason,
          label.modifiedBy,
          label.modifiedAt,
          label.predicted,
          {
            taxonomy: label.taxonomy,
            origin: label.origin,
            cause: label.cause,
            flakiness: label.flakiness,
          },
        ]
      );
      await writeClassification(client, this.project, id, classification);
      return { classification, labels: [...record.labels, label] };
    });
  }
}
