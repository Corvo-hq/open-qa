import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { parse } from "yaml";
import { z } from "zod";
import { credentialSecrets, SecretRedactor } from "@corvo/qa-engine";
import { projectStatus } from "@corvo/qa-inspect";
import {
  FileRunReader,
  holderProcess,
  localLeaseKeys,
  readLocalLock,
  type LocalLock,
} from "@corvo/qa-inspect/server";
import { readProject, readSafeFile } from "./files.mjs";
import type { ReadContext, ReadResult } from "./port";
import type { ResourcesDbReader } from "./resources-db";
import type {
  Budget,
  BudgetLimit,
  Inventory,
  ResourceHealth,
  ResourcePool,
  ResourceRow,
  ResourceState,
  Resources,
  WaitingRun,
} from "./resources-types";

/** Kind shown for legacy `QA_RESOURCES` entries, matching the conductor's lease events. */
export const NAMED_KIND = "named";
const HISTORY_LIMIT = 200;
const EVENT_PAGE = 100;
const BUDGET_DAYS = 30;
const ENV_LIMIT = 1024 * 1024;
const publicId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const jsonObject = z.record(z.string(), z.json());
const poolsSchema = z.record(publicId, z.record(publicId, jsonObject));

type LocalInventory =
  | { state: "available"; resources: { id: string; kind: string; value: Json }[] }
  | { state: Exclude<Inventory["state"], "available" | "locks-unreadable"> };

/**
 * Reads only the names in `.qa/.env.local`. Values are hashed for the lock lookup and fed to
 * the secret masking, then dropped; the CLI's privacy rule (mode 600) applies here too.
 */
async function localInventory(qaRoot: string): Promise<LocalInventory> {
  const file = join(qaRoot, ".env.local");
  let content: string;
  try {
    const stat = await lstat(file);
    if (!stat.isFile()) return { state: "invalid" };
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) return { state: "not-private" };
    content = await readSafeFile(qaRoot, ".env.local", ENV_LIMIT);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { state: "not-configured" };
    return { state: "invalid" };
  }
  let env: Record<string, string | undefined>;
  try {
    env = parseEnv(content);
  } catch {
    return { state: "invalid" };
  }
  if (env.QA_RESOURCES === undefined && env.QA_RESOURCE_POOLS === undefined)
    return { state: "not-configured" };
  const resources: { id: string; kind: string; value: Json }[] = [];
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
    return { state: "invalid" };
  }
  return { state: "available", resources };
}

type LeasedResource = { actor: string; kind: string; resource: string };
type ScannedRun = {
  id: string;
  flow: string;
  startedAt: number;
  status: ReturnType<typeof projectStatus>;
  leases: LeasedResource[];
  acquiredAt: number | null;
};

const budgetSchema = z
  .object({
    actions: z.number().optional().catch(undefined),
    minutes: z.number().optional().catch(undefined),
    usd: z.number().optional().catch(undefined),
  })
  .optional()
  .catch(undefined);
const configSchema = z
  .object({
    defaults: z.object({ budget: budgetSchema }).optional().catch(undefined),
    budgets: z.record(z.string(), budgetSchema).optional().catch(undefined),
    confirmAbove: budgetSchema,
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
  const usd = (value: number | undefined) => (value === undefined ? null : `$${value.toFixed(2)}`);
  return [
    {
      label: "Cost limit per run",
      value: usd(config.defaults?.budget?.usd),
      source: "config.yaml at defaults.budget.usd; suites and flows can override it",
    },
    ...Object.entries(config.budgets ?? {})
      .filter(([, budget]) => budget?.usd !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tier, budget]) => ({
        label: `Cost limit per ${tier.slice(0, 16)} run`,
        value: usd(budget?.usd),
        source: `config.yaml at budgets.${tier.slice(0, 16)}.usd`,
      })),
    {
      label: "Ask before batches above",
      value: usd(config.confirmAbove?.usd),
      source:
        "config.yaml at confirmAbove.usd; when unset, the CLI uses its built-in confirmation threshold",
    },
  ];
}

export class ResourcesAdapter {
  private readonly lockRoot: string;
  constructor(
    private readonly qaRoot: string,
    private readonly projectId: string,
    private readonly options: {
      lockRoot?: string;
      db?: ResourcesDbReader;
      now?: () => number;
      probe?: Parameters<typeof holderProcess>[1];
      historyLimit?: number;
    } = {}
  ) {
    this.lockRoot = options.lockRoot ?? join(homedir(), ".open-qa", "locks");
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
    let timeZone: string;
    try {
      const project = await readProject(this.qaRoot, false);
      if (project.projectId !== context.projectId) throw new Error("Project changed");
      timeZone = project.timeZone;
    } catch {
      return { ...metadata, completeness: "partial", kind: "error", code: "unavailable" };
    }
    const redactor = new SecretRedactor();
    const local = await localInventory(this.qaRoot);
    if (local.state === "available")
      redactor.add(local.resources.flatMap((resource) => credentialSecrets(resource.value)));
    const mask = (value: string) => redactor.text(value);

    const history = await this.history(now);
    const runs = new Map(history.runs.map((run) => [run.id, run]));
    const inventories: Inventory[] = [];
    let partial = history.skipped > 0;

    if (local.state === "available") {
      let unreadable = false;
      const rows = await Promise.all(
        local.resources.map(async ({ id, kind, value }) => {
          const keys = localLeaseKeys(id, value);
          const [byName, byValue] = await Promise.all([
            readLocalLock(this.lockRoot, keys.name),
            readLocalLock(this.lockRoot, keys.value),
          ]);
          if (byName.state === "unreadable" || byValue.state === "unreadable") unreadable = true;
          return this.localRow(id, kind, byName, byValue, now, runs);
        })
      );
      if (unreadable) partial = true;
      inventories.push({
        source: "local",
        state: unreadable ? "locks-unreadable" : "available",
        pools: pools(rows),
        checkedAt: metadata.capturedAt,
      });
    } else {
      if (local.state !== "not-configured") partial = true;
      inventories.push({
        source: "local",
        state: local.state,
        pools: [],
        checkedAt: metadata.capturedAt,
      });
    }

    if (this.options.db) {
      try {
        const snapshot = await this.options.db.read(this.projectId);
        const held = new Map<string, { lease: (typeof snapshot.leases)[number]; actor: string }>();
        for (const lease of snapshot.leases)
          for (const allocation of lease.allocations)
            held.set(allocation.resource, { lease, actor: allocation.actor });
        const rows = snapshot.resources.map(({ id, kind }): ResourceRow => {
          const claim = held.get(id);
          const state: ResourceState = !claim
            ? "available"
            : claim.lease.state === "quarantined"
              ? "quarantined"
              : claim.lease.expired
                ? "expired"
                : "leased";
          return {
            id,
            kind,
            state,
            holder: claim
              ? {
                  runId: claim.lease.runId,
                  inProject: runs.has(claim.lease.runId),
                  actor: claim.actor,
                  leaseId: claim.lease.id,
                  acquiredAt: runs.get(claim.lease.runId)?.acquiredAt ?? null,
                  expiresAt: claim.lease.expiresAt,
                  process: null,
                  heldAs: null,
                }
              : null,
            health: health(id, kind, history.runs),
          };
        });
        inventories.push({
          source: "database",
          state: "available",
          pools: pools(rows),
          checkedAt: snapshot.now.toISOString(),
        });
      } catch {
        partial = true;
        inventories.push({
          source: "database",
          state: "unavailable",
          pools: [],
          checkedAt: metadata.capturedAt,
        });
      }
    }

    const data: Resources = {
      timeZone,
      inventories,
      history: { scanned: history.scanned, limit: history.limit, skipped: history.skipped },
      waiting: history.waiting,
      budget: { ...history.budget, limits: await budgetLimits(this.qaRoot) },
    };
    return {
      ...metadata,
      completeness: partial ? "partial" : "complete",
      kind: "success",
      data: maskResources(data, mask),
    };
  }

  private localRow(
    id: string,
    kind: string,
    byName: LocalLock,
    byValue: LocalLock,
    now: number,
    runs: Map<string, ScannedRun>
  ): ResourceRow {
    const lock = byName.state === "held" ? byName : byValue.state === "held" ? byValue : null;
    const base = { id, kind, health: health(id, kind, [...runs.values()]) };
    if (!lock)
      return {
        ...base,
        state:
          byName.state === "unreadable" || byValue.state === "unreadable" ? "unknown" : "available",
        holder: null,
      };
    const { holder } = lock;
    const run = holder.runId ? runs.get(holder.runId) : undefined;
    const process = holderProcess(holder, this.options.probe);
    const state: ResourceState =
      holder.runId === null
        ? "unknown"
        : holder.expiresAt !== null && holder.expiresAt <= now
          ? "expired"
          : process === "exited"
            ? "orphaned"
            : "leased";
    return {
      ...base,
      state,
      holder: {
        runId: holder.runId,
        inProject: Boolean(run),
        actor: run?.leases.find((lease) => lease.resource === id)?.actor ?? null,
        leaseId: holder.leaseId,
        acquiredAt: holder.startedAt,
        expiresAt: holder.expiresAt,
        process,
        heldAs: holder.resource !== null && holder.resource !== id ? holder.resource : null,
      },
    };
  }

  private async history(now: number) {
    const limit = this.options.historyLimit ?? HISTORY_LIMIT;
    const reader = new FileRunReader(this.qaRoot, this.projectId);
    const records: Awaited<ReturnType<typeof reader.listRuns>>["runs"] = [];
    let cursor: { startedAt: number; id: string } | undefined;
    let skipped = 0;
    try {
      do {
        const page = await reader.listRuns({ limit: 1000, cursor });
        records.push(...page.runs);
        skipped = page.skipped;
        cursor = page.nextCursor ?? undefined;
      } while (cursor && records.length < 10_000);
    } catch {
      skipped++;
    }
    const since = now - BUDGET_DAYS * 86_400_000;
    const budget: Omit<Budget, "limits"> = {
      days: BUDGET_DAYS,
      since,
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
    for (const { run, result } of records) {
      if (run.startedAt < since) continue;
      budget.runs++;
      if (result?.errorReason === "budget") budget.stoppedAtBudget++;
      const usage = result?.usage;
      if (!usage) {
        budget.noUsageRuns++;
        continue;
      }
      budget.actions += usage.actions;
      budget.minutes += usage.minutes;
      if (usage.costUnknown) budget.costUnknownRuns++;
      if (usage.costUsd !== undefined) {
        budget.meteredUsd += usage.costUsd;
        budget.meteredRuns++;
      } else if (!usage.costUnknown) budget.unmeteredRuns++;
    }
    budget.meteredUsd = Number(budget.meteredUsd.toFixed(6));
    budget.minutes = Number(budget.minutes.toFixed(2));

    const runs: ScannedRun[] = [];
    const waiting: WaitingRun[] = [];
    // Lease events come before any step, so the first page of each recent run has them.
    for (const record of records.slice(0, limit)) {
      const { run, result, eventIndex } = record;
      let events: Awaited<ReturnType<typeof reader.readEvents>>["events"] = [];
      try {
        events = eventIndex.count
          ? (await reader.readEvents(run.id, { limit: EVENT_PAGE })).events
          : [];
      } catch {
        skipped++;
      }
      const leases: LeasedResource[] = [];
      let acquiredAt: number | null = null;
      let phase: string | undefined;
      for (const event of events) {
        if (event.kind === "lease_acquired") {
          leases.push(...event.resources);
          acquiredAt ??= run.startedAt + event.t;
        } else if (event.kind === "run_phase") phase = event.phase;
      }
      runs.push({
        id: run.id,
        flow: run.flow || "Unnamed flow",
        startedAt: run.startedAt,
        status: projectStatus({ verdict: result?.verdict }),
        leases,
        acquiredAt,
      });
      // The whole log is on this page, and its last phase is still waiting for resources.
      if (!result && !leases.length && phase === "leasing" && eventIndex.count <= EVENT_PAGE)
        waiting.push({ runId: run.id, flow: run.flow || "Unnamed flow", startedAt: run.startedAt });
    }
    return {
      runs,
      waiting,
      budget,
      skipped,
      scanned: runs.length,
      limit,
    };
  }
}

function health(id: string, kind: string, runs: readonly ScannedRun[]): ResourceHealth {
  const used = runs.filter((run) =>
    run.leases.some((lease) => lease.resource === id && lease.kind === kind)
  );
  const failed = (run: ScannedRun) => ["failed", "error"].includes(run.status.status);
  let failedInARow = 0;
  for (const run of used) {
    if (run.status.status === "passed") break;
    if (failed(run)) failedInARow++;
  }
  const mention = (run: ScannedRun | undefined) =>
    run ? { runId: run.id, startedAt: run.startedAt } : null;
  const last = used[0];
  return {
    runs: used.length,
    last: last
      ? {
          runId: last.id,
          startedAt: last.startedAt,
          status: last.status.status,
          word: last.status.word,
          tone: last.status.tone,
        }
      : null,
    lastPassed: mention(used.find((run) => run.status.status === "passed")),
    lastFailed: mention(used.find(failed)),
    failedInARow,
  };
}

const ATTENTION: readonly ResourceState[] = ["expired", "orphaned", "quarantined", "unknown"];
function pools(rows: ResourceRow[]): ResourcePool[] {
  const byKind = new Map<string, ResourceRow[]>();
  for (const row of rows) byKind.set(row.kind, [...(byKind.get(row.kind) ?? []), row]);
  return [...byKind.entries()]
    .sort(([a], [b]) => (a === NAMED_KIND ? 1 : b === NAMED_KIND ? -1 : a.localeCompare(b)))
    .map(([kind, resources]) => ({
      kind,
      total: resources.length,
      inUse: resources.filter((row) => row.state !== "available").length,
      attention: resources.filter((row) => ATTENTION.includes(row.state)).length,
      resources: resources.sort(
        (a, b) =>
          Number(ATTENTION.includes(b.state)) - Number(ATTENTION.includes(a.state)) ||
          a.id.localeCompare(b.id)
      ),
    }));
}

/** The last boundary: every identifier that leaves the server passes the run's masking. */
export function maskResources(data: Resources, mask: (value: string) => string): Resources {
  const text = <T extends string | null>(value: T): T => (value === null ? null : mask(value)) as T;
  const mention = <T extends { runId: string } | null>(value: T): T =>
    (value ? { ...value, runId: mask(value.runId) } : value) as T;
  return {
    ...data,
    inventories: data.inventories.map((inventory) => ({
      ...inventory,
      pools: inventory.pools.map((pool) => ({
        ...pool,
        kind: mask(pool.kind),
        resources: pool.resources.map((row) => ({
          ...row,
          id: mask(row.id),
          kind: mask(row.kind),
          holder: row.holder && {
            ...row.holder,
            // A run ID that only resolves unmasked must not become a link.
            inProject: row.holder.inProject && text(row.holder.runId) === row.holder.runId,
            runId: text(row.holder.runId),
            actor: text(row.holder.actor),
            leaseId: text(row.holder.leaseId),
            heldAs: text(row.holder.heldAs),
          },
          health: {
            ...row.health,
            last: mention(row.health.last),
            lastPassed: mention(row.health.lastPassed),
            lastFailed: mention(row.health.lastFailed),
          },
        })),
      })),
    })),
    waiting: data.waiting.map((run) => ({ ...run, runId: mask(run.runId), flow: mask(run.flow) })),
  };
}
