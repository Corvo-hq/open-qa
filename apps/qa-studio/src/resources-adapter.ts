import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { credentialSecrets, privateEnvSecrets, SecretRedactor } from "@corvo/qa-engine";
import { projectStatus } from "@corvo/qa-inspect";
import {
  FileRunReader,
  holderProcess,
  localLeaseKeys,
  readConsumerManifest,
  readLocalLock,
  type LocalLock,
  type RunMetadata,
} from "@corvo/qa-inspect/server";
import { QA_STATUS } from "@corvo/qa-inspect/vocabulary";
import { readDoctorSummary } from "./diagnostics-adapter";
import { readProject, readSafeFile } from "./files.mjs";
import type { ReadContext, ReadResult } from "./port";
import type { RequestedResource, ResourcesDbReader, RunSpend, Waiting } from "./resources-db";
import {
  BUDGET_SCOPES,
  DATABASE_STATES,
  HOLDER_PROCESSES,
  INVENTORY_STATES,
  POOL_CHECK_STATES,
  RESOURCE_STATES,
  type Budget,
  type BudgetLimit,
  type Inventory,
  type PoolCheck,
  type ResourceHealth,
  type ResourcePool,
  type ResourceRow,
  type ResourceState,
  type Resources,
  type RunRef,
  type Spend,
  type WaitHolder,
  type WaitingRun,
  type WaitNeed,
} from "./resources-types";
import { validId } from "./urls";

/** Kind shown for legacy `QA_RESOURCES` entries, matching the conductor's lease events. */
export const NAMED_KIND = "named";
const HISTORY_LIMIT = 200;
const EVENT_PAGE = 100;
const BUDGET_DAYS = 30;
/** Far above a real pool; it only bounds the page. What is left out is counted. */
const WAITING_LIMIT = 200;
const WAIT_HOLDER_LIMIT = 100;
const LOOKUP_BATCH = 16;
const ENV_LIMIT = 1024 * 1024;
const publicId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const jsonObject = z.record(z.string(), z.json());
const poolsSchema = z.record(publicId, z.record(publicId, jsonObject));

type LocalResource = { id: string; kind: string; value: Json };
type LocalInventory = {
  state: Exclude<Inventory["state"], "unavailable" | "locks-unreadable">;
  resources: LocalResource[];
  /** Everything the CLI treats as private in this file, for masking only. */
  secrets: string[];
};
const none = (state: LocalInventory["state"], secrets: string[] = []): LocalInventory => ({
  state,
  resources: [],
  secrets,
});

class NotPrivateError extends Error {}
/**
 * Reads the names in `.qa/.env.local`. Values are hashed for the lock lookup and fed to the
 * secret masking, then dropped. Like the CLI, it checks the mode of the file it has opened.
 */
async function localInventory(qaRoot: string): Promise<LocalInventory> {
  let env: Record<string, string | undefined>;
  try {
    env = parseEnv(
      await readSafeFile(qaRoot, ".env.local", ENV_LIMIT, (stat) => {
        if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new NotPrivateError();
      })
    );
  } catch (error) {
    if (error instanceof NotPrivateError) return none("not-private");
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return none(missing ? "not-configured" : "invalid");
  }
  const secrets = privateEnvSecrets(env, consumerPublicEnv(qaRoot));
  if (env.QA_RESOURCES === undefined && env.QA_RESOURCE_POOLS === undefined)
    return none("not-configured", secrets);
  const resources: LocalResource[] = [];
  try {
    if (env.QA_RESOURCES !== undefined)
      for (const [id, value] of Object.entries(jsonObject.parse(JSON.parse(env.QA_RESOURCES))))
        resources.push({ id, kind: NAMED_KIND, value: value as Json });
    if (env.QA_RESOURCE_POOLS !== undefined)
      for (const [kind, pool] of Object.entries(
        poolsSchema.parse(JSON.parse(env.QA_RESOURCE_POOLS))
      ))
        for (const [id, value] of Object.entries(pool))
          resources.push({ id, kind, value: value as Json });
  } catch {
    // Parser messages can quote the secret text; only the state leaves this function.
    return none("invalid", secrets);
  }
  // A consumer may not declare the pools themselves public.
  secrets.push(...resources.flatMap((resource) => credentialSecrets(resource.value)));
  return { state: "available", resources, secrets };
}
/** Names that a manifest the CLI accepts declares public. An invalid one declares none. */
function consumerPublicEnv(qaRoot: string): readonly string[] {
  try {
    return readConsumerManifest(qaRoot)?.publicEnv ?? [];
  } catch {
    return [];
  }
}

type LeasedResource = { actor: string; kind: string; resource: string };
type RunSummary = {
  id: string;
  flow: string;
  startedAt: number;
  verdict: string | undefined;
  exploration?: RunMetadata["exploration"];
  events: number;
};
type ScannedRun = {
  id: string;
  startedAt: number;
  status: keyof typeof QA_STATUS;
  finished: boolean;
  leases: LeasedResource[];
};
/** The part of a run's log that says what it leased, and what it still waits for. */
type LeaseLog = {
  leases: LeasedResource[];
  waiting: { since: number; requested: RequestedResource[] | null } | null;
};

const usdSchema = z
  .object({ usd: z.number().positive().finite().optional().catch(undefined) })
  .optional()
  .catch(undefined);
const TIERS = ["T1", "T2", "T3", "T4"] as const;
const configSchema = z
  .object({
    defaults: z.object({ budget: usdSchema }).optional().catch(undefined),
    // Only the tiers a flow can have; any other key is ignored, not shown.
    budgets: z
      .object({ T1: usdSchema, T2: usdSchema, T3: usdSchema, T4: usdSchema })
      .optional()
      .catch(undefined),
    confirmAbove: usdSchema,
  })
  .catch({});
async function budgetLimits(qaRoot: string): Promise<BudgetLimit[]> {
  let config: z.infer<typeof configSchema> = {};
  try {
    config = configSchema.parse(
      parse(await readSafeFile(qaRoot, "config.yaml"), { maxAliasCount: 0 }) ?? {}
    );
  } catch {
    // The project read already proved config.yaml exists; a bad file shows unset limits.
  }
  return [
    { scope: "run", usd: config.defaults?.budget?.usd ?? null },
    ...TIERS.flatMap((scope) => {
      const usd = config.budgets?.[scope]?.usd;
      return usd === undefined ? [] : [{ scope, usd }];
    }),
    { scope: "batch", usd: config.confirmAbove?.usd ?? null },
  ];
}

async function poolCheck(qaRoot: string, projectId: string): Promise<PoolCheck> {
  const { state, summary } = await readDoctorSummary(qaRoot, projectId);
  const check = summary?.checks.find((item) => item.id === "accounts");
  if (check && check.status !== "not_checked")
    return { status: check.status, checkedAt: check.checkedAt };
  const known = state === "available" || state === "missing";
  return { status: known ? "not-checked" : "unreadable", checkedAt: null };
}

export class ResourcesAdapter {
  private readonly lockRoot: string;
  private readonly reader: FileRunReader;
  constructor(
    private readonly qaRoot: string,
    private readonly projectId: string,
    private readonly options: {
      lockRoot?: string;
      db?: ResourcesDbReader;
      /** Private values from outside `.env.local`, such as the database password. */
      secrets?: readonly string[];
      now?: () => number;
      probe?: Parameters<typeof holderProcess>[1];
      historyLimit?: number;
    } = {}
  ) {
    this.lockRoot = options.lockRoot ?? join(homedir(), ".open-qa", "locks");
    this.reader = new FileRunReader(qaRoot, projectId);
  }

  async resources(context: ReadContext): Promise<ReadResult<Resources>> {
    if (context.principal !== "local-owner" || context.projectId !== this.projectId)
      throw new Error("Project is not accessible");
    const now = this.options.now?.() ?? Date.now();
    const metadata = {
      schemaVersion: 1,
      source: "local",
      capturedAt: new Date(now).toISOString(),
    } as const;
    const unavailable = {
      ...metadata,
      completeness: "partial",
      kind: "error",
      code: "unavailable",
    } as const;
    let timeZone: string;
    try {
      const project = await readProject(this.qaRoot, false);
      if (project.projectId !== context.projectId) throw new Error("Project changed");
      timeZone = project.timeZone;
    } catch {
      return unavailable;
    }
    const local = await localInventory(this.qaRoot);
    const redactor = new SecretRedactor();
    try {
      redactor.add([...local.secrets, ...(this.options.secrets ?? [])]);
    } catch {
      // Too many values to mask: show nothing rather than something unmasked.
      return unavailable;
    }
    const mask = (value: string) => redactor.text(value);
    const history = await this.history(now);
    const runs = new Map(history.runs.map((run) => [run.id, run]));
    const [localRead, databaseRead, limits, check] = await Promise.all([
      this.readLocks(local),
      this.readDatabase(history),
      budgetLimits(this.qaRoot),
      poolCheck(this.qaRoot, this.projectId),
    ]);
    // The recent history is a window for health. A current holder can be older than that.
    const holders = new Map(runs);
    for (const run of await this.lookup(
      [
        ...localRead.locks.flatMap(({ lock }) => (lock?.holder.runId ? [lock.holder.runId] : [])),
        ...(databaseRead.inventory?.resources.flatMap(({ claim }) =>
          claim ? [claim.runId] : []
        ) ?? []),
        ...(databaseRead.waiting?.runs.map((run) => run.id) ?? []),
      ].filter((id) => !runs.has(id))
    ))
      holders.set(run.id, run);
    const ref = (runId: string, recorded: boolean): RunRef => {
      const masked = mask(runId);
      return {
        runId: masked,
        linkId: recorded && masked === runId && validId(runId) ? runId : null,
      };
    };
    const health = healthReader(history.runs, ref);
    const rowContext = { now, holders, ref, health };

    const inventories: Inventory[] = [];
    const localRows = localRead.locks.map((item): PoolRow => {
      const row = this.localRow(item, rowContext);
      return {
        kind: item.resource.kind,
        named: item.resource.kind === NAMED_KIND,
        account: item.account,
        holderId: item.lock?.holder.runId ?? null,
        // The next local lease clears expired locks.
        held: row.state !== "available" && row.state !== "expired",
        row,
      };
    });
    const sharedRows = databaseRead.inventory?.resources.map(
      ({ id, kind, account, claim }): PoolRow => ({
        kind,
        // A shared pool finds a named resource by its ID alone, whatever its kind.
        named: true,
        account: String(account),
        holderId: claim?.runId ?? null,
        // An expired claim keeps the account until it is recovered.
        held: claim !== null,
        row: {
          id,
          state: !claim
            ? "available"
            : claim.state === "quarantined"
              ? "quarantined"
              : claim.expired
                ? "expired"
                : "leased",
          holder: claim && {
            run: ref(claim.runId, holders.has(claim.runId)),
            recorded: holders.has(claim.runId),
            actor: claim.actor,
            expiresAt: claim.expiresAt,
            process: null,
            heldAs: claim.heldAs !== null && claim.heldAs !== id ? claim.heldAs : null,
          },
          health: health(id, kind),
        },
      })
    );
    inventories.push({
      source: "local",
      state: local.state === "available" && localRead.unreadable ? "locks-unreadable" : local.state,
      pools: pools(localRows),
      truncated: false,
      check,
    });
    if (databaseRead.state !== "not-configured")
      inventories.push({
        source: "database",
        state: databaseRead.inventory ? "available" : "unavailable",
        pools: pools(sharedRows ?? []),
        truncated: databaseRead.inventory?.truncated ?? false,
        check: null,
      });

    const shared = databaseRead.waiting;
    const sharedIds = new Set(shared?.runs.map((run) => run.id));
    // The database decides whether a run that it has still waits: a local copy can be behind, so
    // it counts only for a run that the database lacks. Such a run waits for the shared pools,
    // because only they record there. One that has finished here waits for nothing.
    const waiting = [
      ...(shared?.runs ?? [])
        .filter((run) => !holders.get(run.id)?.finished)
        .map((run) => ({ run, source: "database" as const, rows: sharedRows ?? null })),
      ...history.waiting
        .filter((run) => !sharedIds.has(run.id) && !shared?.known.has(run.id))
        .map((run) => ({
          run,
          source: "local" as const,
          rows: local.state === "available" ? localRows : null,
        })),
    ].sort((a, b) => b.run.since - a.run.since || a.run.id.localeCompare(b.run.id));

    const data: Resources = {
      timeZone,
      inventories,
      history: { scanned: history.scanned, limit: history.limit, skipped: history.skipped },
      waiting: {
        runs: waiting
          .slice(0, WAITING_LIMIT)
          .map(({ run, source, rows }) =>
            waitingRun(run, source, rows, ref(run.id, source === "local" || holders.has(run.id)))
          ),
        more: Math.max(0, waiting.length - WAITING_LIMIT) + (shared?.more ?? 0),
        unread: shared?.unread ?? 0,
        database: {
          state: !this.options.db ? "not-configured" : shared ? "available" : "unavailable",
        },
      },
      budget: {
        days: BUDGET_DAYS,
        since: history.since,
        ...databaseRead.spend,
        limits,
      },
    };
    const partial =
      history.skipped > 0 ||
      localRead.unreadable ||
      !["available", "not-configured"].includes(local.state) ||
      databaseRead.state === "unavailable" ||
      (databaseRead.inventory?.truncated ?? false) ||
      (databaseRead.waiting?.unread ?? 0) > 0;
    return {
      ...metadata,
      completeness: partial ? "partial" : "complete",
      kind: "success",
      data: maskResources(data, mask),
    };
  }

  private async readLocks(local: LocalInventory) {
    let unreadable = false;
    const locks = await Promise.all(
      local.resources.map(async (resource) => {
        const keys = localLeaseKeys(resource.id, resource.value);
        const both = await Promise.all([
          readLocalLock(this.lockRoot, keys.name),
          readLocalLock(this.lockRoot, keys.value),
        ]);
        const unknown = both.some((lock) => lock.state === "unreadable");
        unreadable ||= unknown;
        const lock = both.find((item): item is Held => item.state === "held") ?? null;
        return { resource, account: keys.value, lock, unknown };
      })
    );
    return { locks, unreadable };
  }

  /** The shared inventory and waits, and spend from both stores with each run counted once. */
  private async readDatabase(history: History) {
    const { db } = this.options;
    const here = [...history.spend.keys()];
    if (!db)
      return {
        state: "not-configured",
        inventory: null,
        waiting: null,
        spend: localSpend(history.spend, "not-configured"),
      } as const;
    const [inventory, waiting, recorded] = await Promise.all([
      db.inventory(this.projectId).catch(() => null),
      db
        .waiting(
          this.projectId,
          history.waiting.map((run) => run.id)
        )
        .catch(() => null),
      db.spend(this.projectId, history.since, here).catch(() => null),
    ]);
    return {
      state: inventory && waiting && recorded ? "available" : "unavailable",
      inventory,
      waiting,
      spend: recorded
        ? {
            ...totalSpend(
              here.map((id) => mergeSpend(history.spend.get(id)!, recorded.shared.get(id))),
              recorded.elsewhere
            ),
            sources: {
              local: here.length,
              database: { state: "available" as const, runs: recorded.elsewhere.runs },
            },
          }
        : localSpend(history.spend, "unavailable"),
    } as const;
  }

  private localRow(
    item: { resource: LocalResource; lock: Held | null; unknown: boolean },
    context: {
      now: number;
      holders: Map<string, ScannedRun>;
      ref: MakeRef;
      health: (id: string, kind: string) => ResourceHealth;
    }
  ): ResourceRow {
    const { id, kind } = item.resource;
    const base = { id, health: context.health(id, kind) };
    if (!item.lock) return { ...base, state: item.unknown ? "unknown" : "available", holder: null };
    const { holder } = item.lock;
    const run = holder.runId === null ? undefined : context.holders.get(holder.runId);
    const process = holderProcess(holder, this.options.probe);
    const state: ResourceState =
      holder.runId === null
        ? "unknown"
        : holder.expiresAt !== null && holder.expiresAt <= context.now
          ? "expired"
          : process === "exited"
            ? "orphaned"
            : "leased";
    const heldAs = holder.resource !== null && holder.resource !== id ? holder.resource : null;
    return {
      ...base,
      state,
      holder: {
        run: holder.runId === null ? null : context.ref(holder.runId, Boolean(run)),
        recorded: Boolean(run),
        actor: run?.leases.find((lease) => lease.resource === (heldAs ?? id))?.actor ?? null,
        expiresAt: holder.expiresAt,
        process,
        heldAs,
      },
    };
  }

  /**
   * One pass over the run store. Every run of the period counts for spend, the latest ones for
   * health, and every unfinished one can still be waiting, however many newer runs there are.
   */
  private async history(now: number) {
    const limit = this.options.historyLimit ?? HISTORY_LIMIT;
    const since = now - BUDGET_DAYS * 86_400_000;
    const spend = new Map<string, RunSpend>();
    const unfinished: RunSummary[] = [];
    let recent: RunSummary[] = [];
    const newest = () => {
      recent.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
      recent = recent.slice(0, limit);
    };
    let skipped = 0;
    try {
      ({ skipped } = await this.reader.scanRuns((row) => {
        const run = summary(row);
        if (run.startedAt >= since) spend.set(run.id, recordedSpend(row));
        if (mayWait(run)) unfinished.push(run);
        recent.push(run);
        if (recent.length >= limit * 2 + 100) newest();
      }));
    } catch {
      skipped++;
    }
    newest();
    const logs = new Map<string, LeaseLog | null>();
    const reads = [...new Map([...unfinished, ...recent].map((run) => [run.id, run])).values()];
    for (let start = 0; start < reads.length; start += LOOKUP_BATCH)
      await Promise.all(
        reads.slice(start, start + LOOKUP_BATCH).map(async (run) => {
          const log = await this.leaseLog(run);
          if (!log) skipped++;
          logs.set(run.id, log);
        })
      );
    return {
      runs: recent.map((run) => scanned(run, logs.get(run.id) ?? null)),
      waiting: unfinished.flatMap((run): Waiting[] => {
        const wait = logs.get(run.id)?.waiting;
        return wait ? [{ id: run.id, flow: run.flow || "Unnamed flow", ...wait }] : [];
      }),
      since,
      spend,
      skipped,
      scanned: recent.length,
      limit,
    };
  }

  /** Lease events come before any step, so the first page of a log has them. */
  private async leaseLog(run: RunSummary): Promise<LeaseLog | null> {
    if (!run.events) return { leases: [], waiting: null };
    let events: Awaited<ReturnType<FileRunReader["readEvents"]>>["events"];
    try {
      ({ events } = await this.reader.readEvents(run.id, { limit: EVENT_PAGE }));
    } catch {
      return null;
    }
    const leases: LeasedResource[] = [];
    let waiting: LeaseLog["waiting"] = null;
    for (const event of events) {
      const at = run.startedAt + event.t;
      if (event.kind === "run_phase")
        waiting = event.phase === "leasing" ? { since: at, requested: null } : null;
      else if (event.kind === "lease_requested")
        waiting = { since: at, requested: event.resources };
      else if (event.kind === "lease_failed") waiting = null;
      else if (event.kind === "lease_acquired") {
        waiting = null;
        leases.push(...event.resources);
      }
    }
    return { leases, waiting: mayWait(run) ? waiting : null };
  }

  /** Reads the named runs that this machine has; the others belong elsewhere or are gone. */
  private async lookup(ids: readonly string[]): Promise<ScannedRun[]> {
    const wanted = [...new Set(ids)].filter(validId);
    const found: ScannedRun[] = [];
    for (let start = 0; start < wanted.length; start += LOOKUP_BATCH)
      for (const run of await Promise.all(
        wanted.slice(start, start + LOOKUP_BATCH).map(async (id) => {
          try {
            const row = summary(await this.reader.readMetadata(id));
            return scanned(row, await this.leaseLog(row));
          } catch {
            return null;
          }
        })
      ))
        if (run) found.push(run);
    return found;
  }
}

type Held = Extract<LocalLock, { state: "held" }>;
type History = Awaited<ReturnType<ResourcesAdapter["history"]>>;
type MakeRef = (runId: string, recorded: boolean) => RunRef;
const round = (value: number, digits: number) => Number(value.toFixed(digits));

function summary({ run, result, eventIndex, exploration }: RunMetadata): RunSummary {
  return {
    id: run.id,
    flow: run.flow,
    startedAt: run.startedAt,
    verdict: result?.verdict,
    exploration,
    events: eventIndex.count,
  };
}
/** Later events that are not on the page a lease log is read from could have ended the wait. */
function mayWait(run: RunSummary) {
  return (
    !run.exploration && run.verdict === undefined && run.events > 0 && run.events <= EVENT_PAGE
  );
}
function scanned(run: RunSummary, log: LeaseLog | null): ScannedRun {
  return {
    id: run.id,
    startedAt: run.startedAt,
    status: projectStatus({ verdict: run.verdict, exploration: run.exploration?.stop }).status,
    finished: run.verdict !== undefined || !!run.exploration,
    leases: log?.leases ?? [],
  };
}

function recordedSpend({ result }: RunMetadata): RunSpend {
  const usage = result?.usage;
  return {
    measured: usage !== undefined,
    costUsd: usage?.costUsd ?? null,
    costUnknown: usage?.costUnknown ?? false,
    stoppedAtBudget: result?.errorReason === "budget",
    actions: usage?.actions ?? null,
    minutes: usage?.minutes ?? null,
  };
}
/** One record of a run from two: a field that one store lacks comes from the other. */
function mergeSpend(local: RunSpend, shared: RunSpend | undefined): RunSpend {
  if (!shared) return local;
  return {
    measured: local.measured || shared.measured,
    // A recorded cost of zero is a cost, not a missing one.
    costUsd: local.costUsd ?? shared.costUsd,
    costUnknown: local.costUnknown || shared.costUnknown,
    stoppedAtBudget: local.stoppedAtBudget || shared.stoppedAtBudget,
    actions: local.actions ?? shared.actions,
    minutes: local.minutes ?? shared.minutes,
  };
}
const NO_SPEND: Spend = {
  runs: 0,
  meteredUsd: 0,
  meteredRuns: 0,
  costUnknownRuns: 0,
  unmeteredRuns: 0,
  noUsageRuns: 0,
  stoppedAtBudget: 0,
  actions: 0,
  minutes: 0,
};
/** Adds runs to totals by the same rules as the database's own total. */
function totalSpend(runs: Iterable<RunSpend>, start: Spend = NO_SPEND): Spend {
  const sum = { ...start };
  for (const run of runs) {
    sum.runs++;
    sum.actions += run.actions ?? 0;
    sum.minutes += run.minutes ?? 0;
    if (run.stoppedAtBudget) sum.stoppedAtBudget++;
    if (run.costUnknown) sum.costUnknownRuns++;
    if (run.costUsd !== null) {
      sum.meteredUsd += run.costUsd;
      sum.meteredRuns++;
    } else if (!run.measured) sum.noUsageRuns++;
    else if (!run.costUnknown) sum.unmeteredRuns++;
  }
  return { ...sum, meteredUsd: round(sum.meteredUsd, 6), minutes: round(sum.minutes, 2) };
}
function localSpend(
  runs: ReadonlyMap<string, RunSpend>,
  state: "not-configured" | "unavailable"
): Omit<Budget, "days" | "since" | "limits"> {
  return {
    ...totalSpend(runs.values()),
    sources: { local: runs.size, database: { state, runs: 0 } },
  };
}

/** Indexes the scanned runs once, so a large pool does not walk the history per resource. */
function healthReader(runs: readonly ScannedRun[], ref: MakeRef) {
  const key = (id: string, kind: string) => JSON.stringify([kind, id]);
  const used = new Map<string, ScannedRun[]>();
  for (const run of runs)
    for (const name of new Set(run.leases.map((lease) => key(lease.resource, lease.kind)))) {
      const list = used.get(name);
      if (list) list.push(run);
      else used.set(name, [run]);
    }
  return (id: string, kind: string): ResourceHealth => {
    const list = used.get(key(id, kind)) ?? [];
    let failedInARow = 0;
    for (const { status } of list) {
      if (status === "passed") break;
      if (status === "failed" || status === "error") failedInARow++;
    }
    const last = list[0];
    return {
      runs: list.length,
      last: last
        ? { run: ref(last.id, true), startedAt: last.startedAt, status: last.status }
        : null,
      lastPassedAt: list.find((run) => run.status === "passed")?.startedAt ?? null,
      failedInARow,
    };
  };
}

type PoolRow = {
  kind: string;
  /** Whether a run can ask for this resource by its name. */
  named: boolean;
  /** Equal for two names of one account. */
  account: string;
  holderId: string | null;
  /** The pool would refuse to lease it now. */
  held: boolean;
  row: ResourceRow;
};
/**
 * Lists what a run asked for and every other run that holds something from those pools. A
 * lease is granted for the whole request at once, so a free resource in one pool does not
 * clear the runs that hold the rest of it; the reader gets all of them, not a guessed cause.
 */
function waitingRun(
  run: Waiting,
  source: WaitingRun["source"],
  rows: readonly PoolRow[] | null,
  ref: RunRef
): WaitingRun {
  const needs = new Map<string, WaitNeed>();
  for (const { actor, kind, count, resource = null, step = null } of run.requested ?? []) {
    const key = JSON.stringify([kind, resource]);
    let need = needs.get(key);
    if (!need) {
      need = { kind, resource, count: 0, requests: [], pool: null };
      needs.set(key, need);
    }
    need.requests.push({ actor, step, count });
    // A named resource is exclusive and shared by the actors that name it, not taken per actor.
    need.count = resource === null ? need.count + count : 1;
  }
  // A waiting run can briefly hold part of what it asked for; it is not in its own way.
  const inTheWay = ({ held, holderId }: PoolRow) => held && holderId !== run.id;
  // Two names of one account can only be leased once.
  const accounts = (items: readonly PoolRow[]) => new Set(items.map((item) => item.account)).size;
  const held = new Set<PoolRow>();
  for (const need of rows ? needs.values() : []) {
    const pool = rows!.filter(({ kind, named, row }) =>
      need.resource === null ? kind === need.kind : named && row.id === need.resource
    );
    need.pool = { free: accounts(pool.filter((item) => !inTheWay(item))), total: accounts(pool) };
    for (const item of pool) if (inTheWay(item)) held.add(item);
  }
  const holders = waitHolders(held);
  return {
    run: ref,
    source,
    flow: run.flow,
    since: run.since,
    needs: run.requested && [...needs.values()],
    holders: holders.slice(0, WAIT_HOLDER_LIMIT),
    moreHolders: Math.max(0, holders.length - WAIT_HOLDER_LIMIT),
  };
}
/** Each run once with everything it holds, first expiry first. */
function waitHolders(held: Iterable<PoolRow>): WaitHolder[] {
  const holders = new Map<string | null, WaitHolder>();
  for (const { row, holderId } of held) {
    const expiresAt = row.holder?.expiresAt ?? null;
    const known = holders.get(holderId);
    if (!known) {
      holders.set(holderId, {
        run: row.holder?.run ?? null,
        recorded: row.holder?.recorded ?? false,
        state: row.state,
        resources: [row.id],
        expiresAt,
      });
      continue;
    }
    if (!known.resources.includes(row.id)) known.resources.push(row.id);
    if (known.state === "leased") known.state = row.state;
    if (expiresAt !== null) known.expiresAt = Math.min(known.expiresAt ?? expiresAt, expiresAt);
  }
  return [...holders.values()].sort(
    (a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || 0
  );
}

const ATTENTION: readonly ResourceState[] = ["expired", "orphaned", "quarantined", "unknown"];
function pools(rows: readonly { kind: string; row: ResourceRow }[]): ResourcePool[] {
  const byKind = new Map<string, ResourceRow[]>();
  for (const { kind, row } of rows) {
    const list = byKind.get(kind);
    if (list) list.push(row);
    else byKind.set(kind, [row]);
  }
  const attention = (row: ResourceRow) => Number(ATTENTION.includes(row.state));
  return [...byKind.entries()]
    .sort(([a], [b]) => (a === NAMED_KIND ? 1 : b === NAMED_KIND ? -1 : a.localeCompare(b)))
    .map(([kind, resources]) => ({
      kind,
      total: resources.length,
      inUse: resources.filter((row) => row.state !== "available").length,
      attention: resources.filter(attention).length,
      resources: resources.sort((a, b) => attention(b) - attention(a) || a.id.localeCompare(b.id)),
    }));
}

/** Fields that Studio itself writes from a fixed list, and the values each one can have. */
const FIXED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  source: ["local", "database"],
  state: [...RESOURCE_STATES, ...INVENTORY_STATES, ...DATABASE_STATES],
  process: HOLDER_PROCESSES,
  status: [...Object.keys(QA_STATUS), ...POOL_CHECK_STATES],
  scope: BUDGET_SCOPES,
};
/** Checked formats: a time zone this machine knows, and ISO times. */
const CHECKED_FIELDS: readonly string[] = ["timeZone", "checkedAt"];
const SHOWN_LENGTH = 256;
/** Names have no length limit where they are written. Cut only after masking, never through a secret. */
function clip(text: string) {
  if (text.length <= SHOWN_LENGTH) return text;
  return text.slice(0, SHOWN_LENGTH).replace(/[\uD800-\uDBFF]$/, "") + "…";
}
/**
 * The last boundary: every string that leaves the server passes the run's masking, whatever
 * field it is in. Only the fixed fields above are exempt, and only for their own values, so a
 * new field is masked unless it is listed there.
 */
export function maskResources(data: Resources, mask: (value: string) => string): Resources {
  const walk = (value: unknown, key: string): unknown => {
    if (typeof value === "string")
      return CHECKED_FIELDS.includes(key) || FIXED_FIELDS[key]?.includes(value)
        ? value
        : clip(mask(value));
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, walk(item, name)])
    );
  };
  return walk(data, "") as Resources;
}
