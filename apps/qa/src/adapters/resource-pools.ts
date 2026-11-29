import { z } from "zod";
import { jsonObjectSchema } from "@corvo/qa-engine/protocol";

const publicId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const poolsSchema = z.record(publicId, z.record(publicId, jsonObjectSchema));
export function parseResourcePools(value: string | undefined) {
  let pools: z.infer<typeof poolsSchema>;
  try {
    pools = poolsSchema.parse(JSON.parse(value ?? ""));
  } catch {
    throw new Error(
      "Invalid QA_RESOURCE_POOLS; expected JSON {kind: {resourceId: {fields}}}. Add typed pools alongside legacy QA_RESOURCES; see apps/qa/docs/accounts.md"
    );
  }
  const ids = new Set<string>();
  for (const pool of Object.values(pools)) {
    for (const id of Object.keys(pool)) {
      if (ids.has(id))
        throw new Error(
          "Invalid QA_RESOURCE_POOLS; resourceId must be unique across kinds to share legacy name locks. Use distinct, stable IDs; see apps/qa/docs/accounts.md"
        );
      ids.add(id);
    }
  }
  return pools;
}
