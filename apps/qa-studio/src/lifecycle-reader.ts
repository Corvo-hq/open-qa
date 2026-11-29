import { Pool, type PoolConfig } from "pg";
import { z } from "zod";
import { FLOW_LIFECYCLE, type FlowLifecycle } from "@corvo/qa-engine";

export type LifecycleRecord = {
  status: FlowLifecycle;
  firstRun: { revision: string | null } | null;
};
export interface LifecycleReader {
  read(projectId: string, flows: readonly string[]): Promise<Map<string, LifecycleRecord>>;
}

const rowSchema = z.object({
  flow: z.string(),
  status: z.enum(FLOW_LIFECYCLE),
  first_run_id: z.string().nullable(),
  first_run_revision: z.string().nullable(),
});

// Same TLS rules as the QA CLI: remote hosts need verified TLS unless sslmode=disable is explicit.
export function connectionConfig(url: string): PoolConfig {
  const target = URL.canParse(url) ? new URL(url) : null;
  if (!target || !["postgres:", "postgresql:"].includes(target.protocol))
    throw new Error("QA_DATABASE_URL must be a PostgreSQL connection URL");
  const tls = ["sslmode", "sslcert", "sslkey", "sslrootcert", "ssl", "uselibpqcompat"];
  if (tls.some((key) => target.searchParams.getAll(key).length > 1))
    throw new Error("Conflicting QA PostgreSQL TLS settings");
  const mode = target.searchParams.get("sslmode");
  if (
    target.searchParams.has("ssl") ||
    target.searchParams.has("uselibpqcompat") ||
    (mode !== null && !["disable", "require", "verify-full"].includes(mode))
  )
    throw new Error("Use verified QA PostgreSQL TLS or explicitly set sslmode=disable");
  const host = target.searchParams.get("host") ?? target.hostname;
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) || host.startsWith("/");
  if (mode === "require") target.searchParams.set("sslmode", "verify-full");
  return {
    connectionString: target.href,
    ssl: mode === "disable" ? false : mode || !local ? { rejectUnauthorized: true } : false,
  };
}

const RETRY_AFTER_MS = 30_000;
export class PgLifecycleReader implements LifecycleReader {
  private readonly pool: Pool;
  constructor(url: string) {
    this.pool = new Pool({
      max: 1,
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 10_000,
      statement_timeout: 5000,
      // Studio never writes: the session refuses INSERT, UPDATE and DDL.
      options: "-c default_transaction_read_only=on",
      ...connectionConfig(url),
    });
    this.pool.on("error", () => {
      console.error("QA Studio lifecycle connection failed");
    });
  }
  private retryAt = 0;
  async read(projectId: string, flows: readonly string[]) {
    if (!flows.length) return new Map<string, LifecycleRecord>();
    // After a failure, skip the database for a while so each page does not wait for a timeout.
    if (Date.now() < this.retryAt) throw new Error("QA database recently unavailable");
    let rows: unknown[];
    try {
      ({ rows } = await this.pool.query(
        "SELECT flow,status,first_run_id,first_run_revision FROM qa.flow_statuses WHERE project_id=$1 AND flow=ANY($2::text[])",
        [projectId, [...flows]]
      ));
    } catch (error) {
      this.retryAt = Date.now() + RETRY_AFTER_MS;
      throw error;
    }
    return new Map(
      rows.map((value) => {
        const row = rowSchema.parse(value);
        return [
          row.flow,
          {
            status: row.status,
            firstRun: row.first_run_id ? { revision: row.first_run_revision } : null,
          },
        ];
      })
    );
  }
}

let shared: { url: string; reader: PgLifecycleReader } | undefined;
export function lifecycleReader(url = process.env.QA_DATABASE_URL): LifecycleReader | undefined {
  if (!url) return undefined;
  if (shared?.url !== url) shared = { url, reader: new PgLifecycleReader(url) };
  return shared.reader;
}
