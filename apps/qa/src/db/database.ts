import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { z } from "zod";

export { publicId } from "../public-id";
export const clockMs = "floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision";

export async function postgresNow(client: Pool | PoolClient) {
  const { rows } = await client.query<{ at: number }>(`SELECT ${clockMs} AS at`);
  return rows[0]!.at;
}

export async function postgresAuditContext(client: PoolClient) {
  const { rows } = await client.query<{ dbUser: string; at: number }>(
    `SELECT session_user AS "dbUser", ${clockMs} AS at`
  );
  return { ...rows[0]!, host: hostname() };
}

export function assertPostgresText(value: unknown): void {
  if (typeof value === "string" && value.includes("\0"))
    throw new Error("QA PostgreSQL text and JSON must not contain NUL characters");
  if (Array.isArray(value)) value.forEach(assertPostgresText);
  else if (value && typeof value === "object")
    for (const [key, entry] of Object.entries(value)) {
      assertPostgresText(key);
      assertPostgresText(entry);
    }
}
export type QaDatabaseOptions = Pick<
  PoolConfig,
  "max" | "ssl" | "statement_timeout" | "idle_in_transaction_session_timeout"
>;
function connectionOptions(url: string, options: QaDatabaseOptions): PoolConfig {
  const parsed = z.url().safeParse(url);
  if (!parsed.success || !["postgres:", "postgresql:"].includes(new URL(url).protocol))
    throw new Error("QA_DATABASE_URL must be a PostgreSQL connection URL");
  const target = new URL(url);
  const tlsKeys = ["sslmode", "sslcert", "sslkey", "sslrootcert", "ssl", "uselibpqcompat"];
  if (options.ssl !== undefined && tlsKeys.some((key) => target.searchParams.has(key)))
    throw new Error("Configure QA PostgreSQL TLS using either URL parameters or ssl options");
  if (tlsKeys.some((key) => target.searchParams.getAll(key).length > 1))
    throw new Error("Conflicting QA PostgreSQL TLS settings");
  if (target.searchParams.has("ssl") || target.searchParams.has("uselibpqcompat"))
    throw new Error("Use verified QA PostgreSQL TLS or explicitly set sslmode=disable");
  const mode = target.searchParams.get("sslmode");
  if (mode !== null && !["disable", "require", "verify-full"].includes(mode))
    throw new Error("Use verified QA PostgreSQL TLS or explicitly set sslmode=disable");
  if (
    mode === "disable" &&
    ["sslcert", "sslkey", "sslrootcert"].some((key) => target.searchParams.has(key))
  )
    throw new Error("Conflicting QA PostgreSQL TLS settings");
  // Explicit settings prevent PGSSLMODE from silently downgrading remote connections.
  const host = target.searchParams.get("host") ?? target.hostname;
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host) || host.startsWith("/");
  const ssl =
    options.ssl ??
    (mode === "disable" ? false : mode || !local ? { rejectUnauthorized: true } : false);
  if (mode === "require") target.searchParams.set("sslmode", "verify-full");
  return { ...options, connectionString: target.href, ssl };
}
export class QaDatabase {
  readonly pool: Pool;
  constructor(url: string, options: QaDatabaseOptions = {}) {
    this.pool = new Pool({
      max: 4,
      connectionTimeoutMillis: 5000,
      statement_timeout: 10_000,
      idle_in_transaction_session_timeout: 15_000,
      ...connectionOptions(url, options),
    });
    this.pool.on("error", () => {
      console.error("QA PostgreSQL idle connection failed");
    });
  }
  async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    const onError = () => {
      broken = true;
      console.error("QA PostgreSQL checked-out connection failed");
    };
    client.on("error", onError);
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      if (broken) throw new Error("QA PostgreSQL transaction connection failed");
      await client.query("COMMIT");
      return result;
    } catch (error) {
      if (!broken) {
        try {
          await client.query("ROLLBACK");
        } catch {
          broken = true;
        }
      }
      throw error;
    } finally {
      client.release(broken);
      client.off("error", onError);
    }
  }
  close() {
    return this.pool.end();
  }
}
export const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
export async function migrateQa(db: QaDatabase, folder = migrationsFolder) {
  const client = await db.pool.connect();
  let broken = false;
  let locked = false;
  let previousTimeout: string | undefined;
  let failed = false;
  let failure: unknown;
  const onError = () => {
    broken = true;
    console.error("QA PostgreSQL migration connection failed");
  };
  client.on("error", onError);
  try {
    const { rows } = await client.query<{ statement_timeout: string }>("SHOW statement_timeout");
    previousTimeout = rows[0]!.statement_timeout;
    await client.query("SET statement_timeout=0");
    await client.query("SELECT pg_advisory_lock(1037, 0)");
    locked = true;
    await migrate(drizzle(client), { migrationsFolder: folder, migrationsSchema: "qa_migrations" });
    if (broken) throw new Error("QA PostgreSQL migration connection failed");
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    if (!broken) {
      if (locked) await client.query("SELECT pg_advisory_unlock(1037, 0)");
      if (previousTimeout !== undefined)
        await client.query("SELECT set_config('statement_timeout',$1,false)", [previousTimeout]);
    }
  } catch (error) {
    broken = true;
    if (!failed) {
      failed = true;
      failure = new Error("QA PostgreSQL migration connection cleanup failed", { cause: error });
    }
  } finally {
    client.release(broken);
    client.off("error", onError);
  }
  if (failed) throw failure;
}
