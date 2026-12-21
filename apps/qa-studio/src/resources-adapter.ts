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
  readLocalLock,
  type LocalLock,
  type RunMetadata,
} from "@corvo/qa-inspect/server";
import { QA_STATUS } from "@corvo/qa-inspect/vocabulary";
import { readDoctorSummary } from "./diagnostics-adapter";
import { readProject, readSafeFile } from "./files.mjs";
import type { ReadContext, ReadResult } from "./port";
import type { ResourcesDbReader } from "./resources-db";
import {
  BUDGET_SCOPES,
  HOLDER_PROCESSES,
  INVENTORY_STATES,
  POOL_CHECK_STATES,
  RESOURCE_STATES,
  SPEND_DATABASE_STATES,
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
  type WaitBlocker,
  type WaitingRun,
  type WaitNeed,
} from "./resources-types";
import { validId } from "./urls";

/** Kind shown for legacy `QA_RESOURCES` entries, matching the conductor's lease events. */
export const NAMED_KIND = "named";
const HISTORY_LIMIT = 200;
const EVENT_PAGE = 100;
const BUDGET_DAYS = 30;
const BLOCKER_LIMIT = 5;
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
  const secrets = privateEnvSecrets(env, await consumerPublicEnv(qaRoot));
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
const consumerSchema = z.object({
  publicEnv: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).default([]),
});
/** Names the consumer declares public for the CLI's masking. Unreadable means none are. */
async function consumerPublicEnv(qaRoot: string): Promise<string[]> {
  try {
    return consumerSchema.parse(JSON.parse(await readSafeFile(qaRoot, "hooks/registry.json")))
      .publicEnv;
  } catch {
    return [];
  }
}

type LeasedResource = { actor: string; kind: string; resource: string };
type RequestedResource = {
  actor: string;
  kind: string;
  count: number;
  resource?: string;
  step?: string;
};
type RunSummary = {
  id: string;
  flow: string;
  startedAt: number;
  verdict: string | undefined;
  events: number;
};
type ScannedRun = {
  id: string;
  startedAt: number;
  status: keyof typeof QA_STATUS;
  leases: LeasedResource[];
};
type Waiting = {
  id: string;
  flow: string;
  since: number;
  requested: RequestedResource[] | null;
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
    const rows = localRead.locks.map((item) => ({
      kind: item.resource.kind,
      account: item.account,
      holderId: item.lock?.holder.runId ?? null,
      row: this.localRow(item, rowContext),
    }));
    inventories.push({
      source: "local",
      state: local.state === "available" && localRead.unreadable ? "locks-unreadable" : local.state,
      pools: pools(rows),
      truncated: false,
      check,
    });
    if (databaseRead.state !== "not-configured")
      inventories.push({
        source: "database",
        state: databaseRead.inventory ? "available" : "unavailable",
        pools: pools(
          databaseRead.inventory?.resources.map(({ id, kind, claim }) => ({
            kind,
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
          })) ?? []
        ),
        truncated: databaseRead.inventory?.truncated ?? false,
        check: null,
      });

    const data: Resources = {
      timeZone,
      inventories,
      history: { scanned: history.scanned, limit: history.limit, skipped: history.skipped },
      waiting: history.waiting.map((run) =>
        waitingRun(run, local.state === "available" ? rows : null, ref)
      ),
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
      (databaseRead.inventory?.truncated ?? false);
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

  /** The shared inventory, and spend from both stores with each run counted once. */
  private async readDatabase(history: History) {
    const { db } = this.options;
    const local = history.spend;
    const only = (state: "not-configured" | "unavailable") => ({
      ...local,
      sources: { local: local.runs, database: { state, runs: 0 } },
    });
    if (!db)
      return { state: "not-configured", inventory: null, spend: only("not-configured") } as const;
    const [inventory, shared] = await Promise.all([
      db.inventory(this.projectId).catch(() => null),
      db.spend(this.projectId, history.since, history).catch(() => null),
    ]);
    const spend: Omit<Budget, "days" | "since" | "limits"> = !shared
      ? only("unavailable")
      : {
          runs: local.runs - shared.sharedUnsettled + shared.runs,
          meteredUsd: round(local.meteredUsd + shared.meteredUsd, 6),
          meteredRuns: local.meteredRuns + shared.meteredRuns,
          costUnknownRuns: local.costUnknownRuns + shared.costUnknownRuns,
          unmeteredRuns: local.unmeteredRuns + shared.unmeteredRuns,
          noUsageRuns: local.noUsageRuns - shared.sharedUnsettled + shared.noUsageRuns,
          stoppedAtBudget: local.stoppedAtBudget + shared.stoppedAtBudget,
          actions: local.actions + shared.actions,
          minutes: round(local.minutes + shared.minutes, 2),
          sources: {
            local: local.runs - shared.sharedUnsettled,
            database: { state: "available", runs: shared.runs },
          },
        };
    return {
      state: inventory && shared ? "available" : "unavailable",
      inventory,
      spend,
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

  /** One pass over the run store: every run counts for spend, the latest ones for health. */
  private async history(now: number) {
    const limit = this.options.historyLimit ?? HISTORY_LIMIT;
    const since = now - BUDGET_DAYS * 86_400_000;
    const spend = new LocalSpend(since);
    let recent: RunSummary[] = [];
    const newest = () => {
      recent.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
      recent = recent.slice(0, limit);
    };
    let skipped = 0;
    try {
      ({ skipped } = await this.reader.scanRuns((row) => {
        spend.add(row);
        recent.push(summary(row));
        if (recent.length >= limit * 2 + 100) newest();
      }));
    } catch {
      skipped++;
    }
    newest();
    const runs: ScannedRun[] = [];
    const waiting: Waiting[] = [];
    for (const run of recent) {
      const log = await this.leaseLog(run);
      if (!log) skipped++;
      runs.push(scanned(run, log));
      if (log?.waiting)
        waiting.push({ id: run.id, flow: run.flow || "Unnamed flow", ...log.waiting });
    }
    return {
      runs,
      waiting,
      since,
      spend: spend.total(),
      settled: spend.settled,
      unsettled: spend.unsettled,
      skipped,
      scanned: runs.length,
      limit,
    };
  }

  /** Lease events come before any step, so the first page of a log has them. */
  private async leaseLog(run: RunSummary) {
    if (!run.events) return { leases: [], waiting: null };
    let events: Awaited<ReturnType<FileRunReader["readEvents"]>>["events"];
    try {
      ({ events } = await this.reader.readEvents(run.id, { limit: EVENT_PAGE }));
    } catch {
      return null;
    }
    const leases: LeasedResource[] = [];
    let waiting: Omit<Waiting, "id" | "flow"> | null = null;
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
    // Later events that are not on this page could have ended the wait.
    const whole = run.events <= EVENT_PAGE;
    return { leases, waiting: whole && run.verdict === undefined ? waiting : null };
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

function summary({ run, result, eventIndex }: RunMetadata): RunSummary {
  return {
    id: run.id,
    flow: run.flow,
    startedAt: run.startedAt,
    verdict: result?.verdict,
    events: eventIndex.count,
  };
}
function scanned(run: RunSummary, log: { leases: LeasedResource[] } | null): ScannedRun {
  return {
    id: run.id,
    startedAt: run.startedAt,
    status: projectStatus({ verdict: run.verdict }).status,
    leases: log?.leases ?? [],
  };
}

class LocalSpend {
  /** Runs in the period by whether they have a result, to match them with the database. */
  readonly settled: string[] = [];
  readonly unsettled: string[] = [];
  private readonly sum: Spend = {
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
  constructor(private readonly since: number) {}
  add({ run, result }: RunMetadata) {
    if (run.startedAt < this.since) return;
    const { sum } = this;
    (result ? this.settled : this.unsettled).push(run.id);
    sum.runs++;
    if (result?.errorReason === "budget") sum.stoppedAtBudget++;
    const usage = result?.usage;
    if (!usage) {
      sum.noUsageRuns++;
      return;
    }
    sum.actions += usage.actions;
    sum.minutes += usage.minutes;
    if (usage.costUnknown) sum.costUnknownRuns++;
    if (usage.costUsd !== undefined) {
      sum.meteredUsd += usage.costUsd;
      sum.meteredRuns++;
    } else if (!usage.costUnknown) sum.unmeteredRuns++;
  }
  total(): Spend {
    return {
      ...this.sum,
      meteredUsd: round(this.sum.meteredUsd, 6),
      minutes: round(this.sum.minutes, 2),
    };
  }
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

type LocalRow = { kind: string; account: string; holderId: string | null; row: ResourceRow };
/** Matches what a run asked for with the local pools it asks, and with the runs in its way. */
function waitingRun(run: Waiting, rows: readonly LocalRow[] | null, ref: MakeRef): WaitingRun {
  const needs = new Map<string, WaitNeed>();
  for (const { actor, kind, count, resource = null, step = null } of run.requested ?? []) {
    const key = JSON.stringify([kind, resource]);
    let need = needs.get(key);
    if (!need) {
      need = { kind, resource, count: 0, requests: [], pool: null, blockers: [], moreBlockers: 0 };
      needs.set(key, need);
    }
    need.requests.push({ actor, step, count });
    // A named resource is exclusive and shared by the actors that name it, not taken per actor.
    need.count = resource === null ? need.count + count : 1;
  }
  for (const need of needs.values()) {
    if (!rows) continue;
    const pool = rows.filter(
      ({ kind, row }) => kind === need.kind && (need.resource === null || row.id === need.resource)
    );
    // The next local lease clears expired locks, so they are not in the way. A waiting run
    // can briefly hold part of what it asked for; it does not block itself.
    const blocks = ({ row, holderId }: LocalRow) =>
      row.state !== "available" && row.state !== "expired" && holderId !== run.id;
    // Two names of one account can only be leased once.
    const accounts = (items: readonly LocalRow[]) =>
      new Set(items.map((item) => item.account)).size;
    const free = accounts(pool.filter((item) => !blocks(item)));
    need.pool = { free, total: accounts(pool) };
    if (free >= need.count) continue;
    const blockers = new Map<string | null, WaitBlocker>();
    for (const { row, holderId } of pool.filter(blocks)) {
      const expiresAt = row.holder?.expiresAt ?? null;
      const known = blockers.get(holderId);
      if (!known) {
        blockers.set(holderId, {
          run: row.holder?.run ?? null,
          recorded: row.holder?.recorded ?? false,
          state: row.state,
          resources: [row.id],
          expiresAt,
        });
        continue;
      }
      known.resources.push(row.id);
      if (known.state === "leased") known.state = row.state;
      if (expiresAt !== null) known.expiresAt = Math.min(known.expiresAt ?? expiresAt, expiresAt);
    }
    const sorted = [...blockers.values()].sort(
      (a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) || 0
    );
    need.blockers = sorted.slice(0, BLOCKER_LIMIT);
    need.moreBlockers = sorted.length - need.blockers.length;
  }
  return {
    run: ref(run.id, true),
    flow: run.flow,
    since: run.since,
    needs: run.requested && [...needs.values()],
  };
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
  state: [...RESOURCE_STATES, ...INVENTORY_STATES, ...SPEND_DATABASE_STATES],
  process: HOLDER_PROCESSES,
  status: [...Object.keys(QA_STATUS), ...POOL_CHECK_STATES],
  scope: BUDGET_SCOPES,
};
/** Checked formats: a time zone this machine knows, and ISO times. */
const CHECKED_FIELDS: readonly string[] = ["timeZone", "checkedAt"];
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
        : mask(value);
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, walk(item, name)])
    );
  };
  return walk(data, "") as Resources;
}
