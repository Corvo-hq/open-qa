import { Pool } from "pg";
import { z } from "zod";
import { connectionConfig } from "./lifecycle-reader";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const count = z.coerce.number().int().nonnegative();
const amount = z.coerce.number().finite().nonnegative();
const resourceSchema = z.object({
  id,
  kind: id,
  run_id: z.string().max(128).nullable(),
  state: z.enum(["active", "quarantined"]).nullable(),
  expires_at: z.date().nullable(),
  expired: z.boolean().nullable(),
  actor: z.string().max(256).nullable(),
  held_as: z.string().max(256).nullable(),
});
export type DbClaim = {
  runId: string;
  state: "active" | "quarantined";
  expiresAt: number;
  /** Decided by the database clock, the same clock that fences leases. */
  expired: boolean;
  actor: string | null;
  /** The name the holder leased, which differs when another name shares the account. */
  heldAs: string | null;
};
export type DbInventory = {
  resources: { id: string; kind: string; claim: DbClaim | null }[];
  /** More resources exist than one read returns. */
  truncated: boolean;
};
const spendSchema = z.object({
  runs: count,
  metered_usd: amount,
  metered_runs: count,
  cost_unknown_runs: count,
  unmetered_runs: count,
  no_usage_runs: count,
  stopped_at_budget: count,
  actions: amount,
  minutes: amount,
  shared_unsettled: count,
});
export type DbSpend = {
  runs: number;
  meteredUsd: number;
  meteredRuns: number;
  costUnknownRuns: number;
  unmeteredRuns: number;
  noUsageRuns: number;
  stoppedAtBudget: number;
  actions: number;
  minutes: number;
  /** Runs of `local.unsettled` that the database also has, counted here instead. */
  sharedUnsettled: number;
};
export interface ResourcesDbReader {
  inventory(projectId: string): Promise<DbInventory>;
  /**
   * Totals the runs started since `since`. A run in `local.settled` already has its result in
   * the local store and is left out, so a run recorded in both stores counts once.
   */
  spend(
    projectId: string,
    since: number,
    local: { settled: readonly string[]; unsettled: readonly string[] }
  ): Promise<DbSpend>;
}
type Query = (text: string, values: unknown[]) => Promise<{ rows: unknown[] }>;

const RETRY_AFTER_MS = 30_000;
const RESOURCE_LIMIT = 10_000;
// `DbLeasePool` claims both the name and the canonical account, so a claim is matched the way
// the pool refuses one: another name of a leased account is held too.
const INVENTORY = `SELECT r.id,r.kind,claim.run_id,claim.state,claim.expires_at,claim.expired,held.actor,held.resource AS held_as
  FROM qa.lease_resources r
  LEFT JOIN LATERAL (
    SELECT l.run_id,l.state,l.expires_at,l.expires_at <= clock_timestamp() AS expired,l.allocations
    FROM qa.lease_claims c JOIN qa.leases l ON l.project_id=c.project_id AND l.id=c.lease_id
    WHERE c.project_id=r.project_id AND c.identity IN ('name:'||r.id,'canonical:'||r.canonical_id)
      AND l.state IN ('active','quarantined')
    ORDER BY c.identity DESC LIMIT 1
  ) claim ON true
  LEFT JOIN LATERAL (
    SELECT a.actor,a.resource
    FROM jsonb_to_recordset(claim.allocations) AS a(actor text,resource text)
    JOIN qa.lease_resources o ON o.project_id=r.project_id AND o.id=a.resource AND o.canonical_id=r.canonical_id
    LIMIT 1
  ) held ON true
  WHERE r.project_id=$1 ORDER BY r.kind,r.id LIMIT ${RESOURCE_LIMIT + 1}`;
// A run's cost is unknown when neither its usage nor the older total column has a price.
const SPEND = `WITH recent AS (
    SELECT id,error_reason,usage,jsonb_typeof(usage)='object' AS measured,
      COALESCE((usage->>'costUsd')::double precision,NULLIF(cost_usd,0)) AS cost,
      COALESCE((usage->>'costUnknown')::boolean,false) AS unpriced
    FROM qa.runs WHERE project_id=$1 AND started_at >= $2 AND id <> ALL($3::text[])
  )
  SELECT count(*) AS runs,
    COALESCE(sum(cost),0) AS metered_usd,
    count(cost) AS metered_runs,
    count(*) FILTER (WHERE unpriced) AS cost_unknown_runs,
    count(*) FILTER (WHERE measured AND cost IS NULL AND NOT unpriced) AS unmetered_runs,
    count(*) FILTER (WHERE measured IS NOT TRUE AND cost IS NULL) AS no_usage_runs,
    count(*) FILTER (WHERE error_reason='budget') AS stopped_at_budget,
    COALESCE(sum((usage->>'actions')::double precision),0) AS actions,
    COALESCE(sum((usage->>'minutes')::double precision),0) AS minutes,
    count(*) FILTER (WHERE id = ANY($4::text[])) AS shared_unsettled
  FROM recent`;

/**
 * Reads the shared lease inventory and recorded spend with SELECT only. It never returns
 * `secret_ref` or a canonical account ID, and has no release, revoke or recovery path: those
 * stay with the trusted maintenance flow.
 */
export class PgResourcesReader implements ResourcesDbReader {
  private readonly retryAt = new Map<string, number>();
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
  async inventory(projectId: string): Promise<DbInventory> {
    return this.attempt("inventory", async () => {
      const { rows } = await this.query(INVENTORY, [projectId]);
      const resources = z.array(resourceSchema).parse(rows);
      return {
        truncated: resources.length > RESOURCE_LIMIT,
        resources: resources.slice(0, RESOURCE_LIMIT).map((row) => ({
          id: row.id,
          kind: row.kind,
          claim:
            row.run_id === null || !row.state || !row.expires_at
              ? null
              : {
                  runId: row.run_id,
                  state: row.state,
                  expiresAt: row.expires_at.getTime(),
                  expired: row.expired === true,
                  actor: row.actor,
                  heldAs: row.held_as,
                },
        })),
      };
    });
  }
  async spend(
    projectId: string,
    since: number,
    local: { settled: readonly string[]; unsettled: readonly string[] }
  ): Promise<DbSpend> {
    return this.attempt("spend", async () => {
      const { rows } = await this.query(SPEND, [
        projectId,
        since,
        [...local.settled],
        [...local.unsettled],
      ]);
      const row = spendSchema.parse(rows[0]);
      return {
        runs: row.runs,
        meteredUsd: row.metered_usd,
        meteredRuns: row.metered_runs,
        costUnknownRuns: row.cost_unknown_runs,
        unmeteredRuns: row.unmetered_runs,
        noUsageRuns: row.no_usage_runs,
        stoppedAtBudget: row.stopped_at_budget,
        actions: row.actions,
        minutes: row.minutes,
        sharedUnsettled: row.shared_unsettled,
      };
    });
  }
  /** After a failure, skip that read for a while so each page does not wait for a timeout. */
  private async attempt<T>(name: string, read: () => Promise<T>): Promise<T> {
    if (Date.now() < (this.retryAt.get(name) ?? 0))
      throw new Error("QA database recently unavailable");
    try {
      return await read();
    } catch (error) {
      this.retryAt.set(name, Date.now() + RETRY_AFTER_MS);
      throw error;
    }
  }
}

/** The connection URL and its password: both can appear in text that Studio shows. */
export function databaseSecrets(url = process.env.QA_DATABASE_URL): string[] {
  if (!url) return [];
  if (!URL.canParse(url)) return [url];
  const { password, searchParams } = new URL(url);
  const values = [url, password, searchParams.get("password") ?? ""];
  try {
    values.push(decodeURIComponent(password));
  } catch {
    // A malformed escape is only ever seen in its written form.
  }
  return [...new Set(values.filter(Boolean))];
}

let shared: { url: string; reader: ResourcesDbReader } | undefined;
export function resourcesDbReader(
  url = process.env.QA_DATABASE_URL
): ResourcesDbReader | undefined {
  if (!url) return undefined;
  if (shared?.url !== url) shared = { url, reader: connect(url) };
  return shared.reader;
}
/** Settings the CLI refuses are an unavailable database, not a reason to hide local resources. */
function connect(url: string): ResourcesDbReader {
  try {
    return PgResourcesReader.connect(url);
  } catch {
    const refused = () => Promise.reject(new Error("QA_DATABASE_URL settings were refused"));
    return { inventory: refused, spend: refused };
  }
}
