import { z } from "zod";
import type { PoolClient } from "pg";
import { QaDatabase, publicId } from "./database";

const resourceSchema = z.strictObject({
  id: publicId,
  kind: publicId,
  canonicalId: publicId,
  secretRef: z
    .string()
    .regex(/^projects\/[a-zA-Z0-9_-]+\/secrets\/[a-zA-Z0-9_-]+\/versions\/(latest|[0-9]+)$/),
});
export type ResourceReference = z.infer<typeof resourceSchema>;
export function parseResourceManifest(value: unknown): ResourceReference[] {
  const parsed = z.array(resourceSchema).max(10_000).safeParse(value);
  if (!parsed.success || new Set(parsed.data.map((r) => r.id)).size !== parsed.data.length)
    throw new Error(
      "Invalid resource manifest; expected distinct IDs, kinds, canonical IDs and Secret Manager references only"
    );
  return parsed.data;
}
export async function lockResources(client: PoolClient, project: string): Promise<boolean> {
  const result = await client.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_xact_lock(1037, hashtext($1)) AS locked",
    [project]
  );
  return result.rows[0]!.locked;
}
export async function importResources(db: QaDatabase, project: string, input: unknown) {
  publicId.parse(project);
  const resources = parseResourceManifest(input);
  await db.transaction(async (client) => {
    if (!(await lockResources(client, project)))
      throw new Error("QA resource inventory is busy; retry import");
    for (const r of resources) {
      const claims = await client.query(
        `SELECT 1 FROM qa.lease_claims WHERE project_id=$1 AND identity = ANY($2::text[])`,
        [project, [`name:${r.id}`, `canonical:${r.canonicalId}`]]
      );
      const existing = await client.query<ResourceReference>(
        `SELECT id,kind,canonical_id AS "canonicalId",secret_ref AS "secretRef" FROM qa.lease_resources WHERE project_id=$1 AND id=$2`,
        [project, r.id]
      );
      const old = existing.rows[0];
      if (old) {
        if (old.canonicalId !== r.canonicalId)
          throw new Error(
            "Resource canonical identity is immutable; add a new ID after manual recovery"
          );
        if (old.kind === r.kind && old.secretRef === r.secretRef) continue;
      }
      if (claims.rowCount) throw new Error("Cannot change a leased or quarantined resource");
      await client.query(
        `INSERT INTO qa.lease_resources(project_id,id,kind,canonical_id,secret_ref) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(project_id,id) DO UPDATE SET kind=excluded.kind,secret_ref=excluded.secret_ref`,
        [project, r.id, r.kind, r.canonicalId, r.secretRef]
      );
    }
  });
  return resources.length;
}
