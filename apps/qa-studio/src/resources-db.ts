import { Pool } from "pg";
import { z } from "zod";
import { connectionConfig } from "./lifecycle-reader";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const resourceSchema = z.object({ id, kind: id });
const leaseSchema = z.object({
  id: z.string().max(128),
  run_id: z.string().max(128),
  actor: z.string().max(256),
  state: z.enum(["active", "quarantined"]),
  expires_at: z.date(),
  expired: z.boolean(),
  allocations: z.array(
    z.object({ actor: z.string().max(256), resource: z.string().max(256) }).loose()
  ),
});
export type DbLeaseSnapshot = {
  now: Date;
  resources: z.infer<typeof resourceSchema>[];
  leases: {
    id: string;
    runId: string;
    state: "active" | "quarantined";
    expiresAt: number;
    /** Decided by the database clock, the same clock that fences leases. */
    expired: boolean;
    allocations: { actor: string; resource: string }[];
  }[];
};
export interface ResourcesDbReader {
  read(projectId: string): Promise<DbLeaseSnapshot>;
}
type Query = (text: string, values: unknown[]) => Promise<{ rows: unknown[] }>;

const RETRY_AFTER_MS = 30_000;
/**
 * Reads the shared lease inventory with SELECT only. It never selects `secret_ref` and has
 * no release, revoke or recovery path: those stay with the trusted maintenance flow.
 */
export class PgResourcesReader implements ResourcesDbReader {
  private retryAt = 0;
  constructor(private readonly query: Query) {}
  static connect(url: string) {
    const pool = new Pool({
      max: 1,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 10_000,
      statement_timeout: 5000,
      options: "-c default_transaction_read_only=on",
      ...connectionConfig(url),
    });
    pool.on("error", () => console.error("QA Studio resources connection failed"));
    return new PgResourcesReader((text, values) => pool.query(text, values));
  }
  async read(projectId: string): Promise<DbLeaseSnapshot> {
    if (Date.now() < this.retryAt) throw new Error("QA database recently unavailable");
    try {
      const [clock, resources, leases] = await Promise.all([
        this.query("SELECT clock_timestamp() AS now", []),
        this.query(
          "SELECT id,kind FROM qa.lease_resources WHERE project_id=$1 ORDER BY kind,id LIMIT 10000",
          [projectId]
        ),
        this.query(
          `SELECT id,run_id,actor,state,expires_at,expires_at <= clock_timestamp() AS expired,allocations
          FROM qa.leases WHERE project_id=$1 AND state IN ('active','quarantined') ORDER BY expires_at LIMIT 10000`,
          [projectId]
        ),
      ]);
      return {
        now: z.object({ now: z.date() }).parse(clock.rows[0]).now,
        resources: z.array(resourceSchema).parse(resources.rows),
        leases: z
          .array(leaseSchema)
          .parse(leases.rows)
          .map((row) => ({
            id: row.id,
            runId: row.run_id,
            state: row.state,
            expiresAt: row.expires_at.getTime(),
            expired: row.expired,
            allocations: row.allocations.map(({ actor, resource }) => ({ actor, resource })),
          })),
      };
    } catch (error) {
      this.retryAt = Date.now() + RETRY_AFTER_MS;
      throw error;
    }
  }
}

let shared: { url: string; reader: PgResourcesReader } | undefined;
export function resourcesDbReader(
  url = process.env.QA_DATABASE_URL
): ResourcesDbReader | undefined {
  if (!url) return undefined;
  if (shared?.url !== url) shared = { url, reader: PgResourcesReader.connect(url) };
  return shared.reader;
}
