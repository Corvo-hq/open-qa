import { Pool } from "pg";
import { z } from "zod";
import { connectionConfig } from "./lifecycle-reader";
import type { Spend } from "./resources-types";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const count = z.coerce.number().int().nonnegative();
const amount = z.coerce.number().finite().nonnegative();
const resourceSchema = z.object({
  id,
  kind: id,
  account: count,
  run_id: z.string().max(128).nullable(),
  state: z.enum(["active", "quarantined"]).nullable(),
  expires_at: z.date().nullable(),
  expired: z.boolean().nullable(),
  actor: z.string().nullable(),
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
  /** `account` is equal for two names of one account. It is not the account's own ID. */
  resources: { id: string; kind: string; account: number; claim: DbClaim | null }[];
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
});
const recordedSchema = z.object({
  id: z.string().max(128),
  measured: z.boolean().nullable(),
  cost: amount.nullable(),
  unpriced: z.boolean(),
  error_reason: z.string().nullable(),
  actions: amount.nullable(),
  minutes: amount.nullable(),
});
/** What one store recorded about one run; null means that store has no value for the field. */
export type RunSpend = {
  measured: boolean;
  costUsd: number | null;
  costUnknown: boolean;
  stoppedAtBudget: boolean;
  actions: number | null;
  minutes: number | null;
};
export type DbSpend = {
  /** Totals of the runs that are only in the database. */
  elsewhere: Spend;
  /** The database's record of each run that the local store has too, by run ID. */
  shared: ReadonlyMap<string, RunSpend>;
};
// As long as the event protocol allows, which sets no limit. The page shortens what it shows.
const name = z.string().min(1);
const waitingSchema = z.object({
  id: z.string().max(128),
  flow: z.string(),
  started_at: amount,
  lease_wait: z.object({
    t: z.number().finite().nonnegative(),
    resources: z
      .array(
        z.object({
          actor: name,
          kind: name,
          count: z.number().int().positive(),
          resource: name.optional(),
          step: name.optional(),
        })
      )
      .nullable(),
  }),
});
export type RequestedResource = {
  actor: string;
  kind: string;
  count: number;
  resource?: string;
  step?: string;
};
export type Waiting = {
  id: string;
  flow: string;
  since: number;
  /** Null when the run did not record what it asked for. */
  requested: RequestedResource[] | null;
};
export type DbWaiting = {
  runs: Waiting[];
  /** Waiting runs beyond the ones one read returns. */
  more: number;
  /** Waiting runs whose record could not be understood; they are not in `runs`. */
  unread: number;
  /** The `local` runs that the database has, waiting or not. */
  known: ReadonlySet<string>;
};
export interface ResourcesDbReader {
  inventory(projectId: string): Promise<DbInventory>;
  /**
   * Totals the runs started since `since`, except `local`: the runs that the local store
   * counts already. Those come back one by one, so the caller can merge the two records.
   */
  spend(projectId: string, since: number, local: readonly string[]): Promise<DbSpend>;
  /** The unfinished runs that wait for this project's shared pools, newest first. */
  waiting(projectId: string, local: readonly string[]): Promise<DbWaiting>;
}
type Query = (text: string, values: unknown[]) => Promise<{ rows: unknown[] }>;

const RETRY_AFTER_MS = 30_000;
const RESOURCE_LIMIT = 10_000;
// `DbLeasePool` claims both the name and the canonical account, so a claim is matched the way
// the pool refuses one: another name of a leased account is held too.
const INVENTORY = `SELECT r.id,r.kind,dense_rank() OVER (ORDER BY r.canonical_id) AS account,claim.run_id,claim.state,claim.expires_at,claim.expired,held.actor,held.resource AS held_as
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
const WAITING_LIMIT = 200;
// A run's cost is unknown when neither its usage nor the older total column has a price. That
// column is 0 until something is added to it, so only the usage can record a cost of zero.
const RUN_SPEND = `id,error_reason,usage,jsonb_typeof(usage)='object' AS measured,
      COALESCE((usage->>'costUsd')::double precision,NULLIF(cost_usd,0)) AS cost,
      COALESCE((usage->>'costUnknown')::boolean,false) AS unpriced,
      (usage->>'actions')::double precision AS actions,
      (usage->>'minutes')::double precision AS minutes`;
const SPEND = `WITH recent AS (
    SELECT ${RUN_SPEND}
    FROM qa.runs WHERE project_id=$1 AND started_at >= $2 AND id <> ALL($3::text[])
  )
  SELECT count(*) AS runs,
    COALESCE(sum(cost),0) AS metered_usd,
    count(cost) AS metered_runs,
    count(*) FILTER (WHERE unpriced) AS cost_unknown_runs,
    count(*) FILTER (WHERE measured AND cost IS NULL AND NOT unpriced) AS unmetered_runs,
    count(*) FILTER (WHERE measured IS NOT TRUE AND cost IS NULL) AS no_usage_runs,
    count(*) FILTER (WHERE error_reason='budget') AS stopped_at_budget,
    COALESCE(sum(actions),0) AS actions,
    COALESCE(sum(minutes),0) AS minutes
  FROM recent`;
const SHARED_SPEND = `SELECT ${RUN_SPEND}
  FROM qa.runs WHERE project_id=$1 AND id = ANY($2::text[])`;
// `PgRunStore` sets `lease_wait` while a run waits and clears it on the answer. A run that a
// lost worker or a cancellation ended keeps the value, so the verdict decides as well.
const WAITING = `SELECT id,flow,started_at,lease_wait,count(*) OVER () AS total
  FROM qa.runs WHERE project_id=$1 AND lease_wait IS NOT NULL AND verdict IS NULL AND started_at IS NOT NULL
  ORDER BY started_at DESC,id LIMIT ${WAITING_LIMIT}`;
const KNOWN = "SELECT id FROM qa.runs WHERE project_id=$1 AND id = ANY($2::text[])";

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
          account: row.account,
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
  async spend(projectId: string, since: number, local: readonly string[]): Promise<DbSpend> {
    return this.attempt("spend", async () => {
      const { rows } = await this.query(SPEND, [projectId, since, [...local]]);
      const row = spendSchema.parse(rows[0]);
      const recorded = local.length
        ? z
            .array(recordedSchema)
            .parse((await this.query(SHARED_SPEND, [projectId, [...local]])).rows)
        : [];
      return {
        elsewhere: {
          runs: row.runs,
          meteredUsd: row.metered_usd,
          meteredRuns: row.metered_runs,
          costUnknownRuns: row.cost_unknown_runs,
          unmeteredRuns: row.unmetered_runs,
          noUsageRuns: row.no_usage_runs,
          stoppedAtBudget: row.stopped_at_budget,
          actions: row.actions,
          minutes: row.minutes,
        },
        shared: new Map(
          recorded.map((run) => [
            run.id,
            {
              measured: run.measured === true,
              costUsd: run.cost,
              costUnknown: run.unpriced,
              stoppedAtBudget: run.error_reason === "budget",
              actions: run.actions,
              minutes: run.minutes,
            },
          ])
        ),
      };
    });
  }
  async waiting(projectId: string, local: readonly string[]): Promise<DbWaiting> {
    return this.attempt("waiting", async () => {
      const { rows } = await this.query(WAITING, [projectId]);
      const total = rows.length ? z.object({ total: count }).parse(rows[0]).total : 0;
      // One by one: a record that cannot be understood does not hide the other runs.
      const runs = rows.flatMap((row) => waitingSchema.safeParse(row).data ?? []);
      const known = local.length
        ? z
            .array(z.object({ id: z.string() }))
            .parse((await this.query(KNOWN, [projectId, [...local]])).rows)
        : [];
      return {
        runs: runs.map((run) => ({
          id: run.id,
          flow: run.flow,
          since: run.started_at + run.lease_wait.t,
          requested: run.lease_wait.resources,
        })),
        more: total - rows.length,
        unread: rows.length - runs.length,
        known: new Set(known.map((run) => run.id)),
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
    return { inventory: refused, spend: refused, waiting: refused };
  }
}
