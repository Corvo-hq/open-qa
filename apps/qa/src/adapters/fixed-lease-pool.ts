import { randomUUID } from "node:crypto";
import { open, readdir, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Lease, LeasePool, LeaseSpec } from "@corvo/qa-engine";
import { jsonObjectSchema, type JsonObject } from "@corvo/qa-engine/protocol";
import {
  acquireLock,
  assertDirectory,
  hasCode,
  lockConflict,
  lockName,
  noFollowRead,
  releaseLock,
} from "./local-files";
import { leaseTransaction } from "./lease-transaction";
import { readLocalEnv } from "./local-env";
import { parseResourcePools } from "./resource-pools";

function canonical(value: JsonObject[string]): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
const timing = z.number().int().positive().max(2_147_483_647);
const requestSchema = z.object({
  actor: z.string().min(1),
  kind: z.string().min(1),
  count: z.number().int().positive().max(100).default(1),
});
const expirySchema = z.object({ expiresAt: z.number().finite().nonnegative() });
type Candidate = { resource: string; value: JsonObject[string]; actor: string; kind?: string };

export class FixedLeasePool implements LeasePool {
  private readonly qaRoot: string;
  private readonly lockRoot: string;
  constructor(qaRoot = ".qa", lockRoot = join(homedir(), ".open-qa", "locks")) {
    this.qaRoot = resolve(qaRoot);
    this.lockRoot = resolve(lockRoot);
  }

  async acquire(spec: LeaseSpec, signal?: AbortSignal): Promise<Lease> {
    signal?.throwIfAborted();
    const requests = z.array(requestSchema).parse(spec.requests ?? []);
    const ttlMs = timing.parse(spec.ttlMs ?? 60 * 60_000);
    const timeoutMs = z
      .number()
      .int()
      .nonnegative()
      .max(2_147_483_647)
      .parse(spec.timeoutMs ?? (requests.length ? 10 * 60_000 : 0));
    const id = randomUUID();
    const names = [...new Set(spec.resources)].sort();
    if (!names.length && !requests.length)
      return {
        id,
        runId: spec.runId,
        actor: spec.actor,
        resources: {},
        expiresAt: Date.now() + ttlMs,
      };
    const env = await readLocalEnv(this.qaRoot);
    let configured: JsonObject = {};
    if (names.length) {
      try {
        configured = jsonObjectSchema.parse(JSON.parse(env.QA_RESOURCES ?? ""));
      } catch {
        throw new Error(
          `Invalid QA_RESOURCES in ${join(this.qaRoot, ".env.local")}; expected a JSON object keyed by exclusive resource name`
        );
      }
    }
    const slots: Candidate[][] = names.map((resource) => {
      if (!Object.hasOwn(configured, resource))
        throw new Error(
          `Requested QA resource ${JSON.stringify(resource)} is not configured in ${join(this.qaRoot, ".env.local")}`
        );
      return [{ resource, value: configured[resource]!, actor: spec.actor }];
    });
    const pools = requests.length ? parseResourcePools(env.QA_RESOURCE_POOLS) : {};
    const counts = new Map<string, number>();
    for (const request of requests) {
      const pool = Object.hasOwn(pools, request.kind) ? pools[request.kind]! : undefined;
      if (!pool)
        throw new Error(
          `Requested QA resource kind ${JSON.stringify(request.kind)} is not configured in QA_RESOURCE_POOLS`
        );
      const count = (counts.get(request.kind) ?? 0) + request.count;
      counts.set(request.kind, count);
      if (Object.keys(pool).length < count)
        throw new Error(`Insufficient QA pool capacity for ${request.kind}`);
      for (let i = 0; i < request.count; i++)
        slots.push(
          Object.entries(pool)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([resource, value]) => ({
              resource,
              value,
              actor: request.actor,
              kind: request.kind,
            }))
        );
    }
    // Try scarce pools first, and avoid permuting interchangeable slots of one kind.
    // An unavailable shared group must not enumerate every possible user assignment.
    slots.sort((a, b) => a.length - b.length);
    const deadline = Date.now() + timeoutMs;
    let conflict = "";
    let retryDelayMs = 50;
    for (;;) {
      signal?.throwIfAborted();
      const result = await leaseTransaction(
        this.lockRoot,
        async () => {
          const expiresAt = Date.now() + ttlMs;
          const selected: Candidate[] = [];
          const held = new Set<string>();
          const take = async (index: number): Promise<boolean> => {
            if (index === slots.length) return true;
            for (const candidate of slots[index]!) {
              signal?.throwIfAborted();
              if (timeoutMs > 0 && Date.now() >= deadline)
                throw new Error(
                  "lease-timeout: QA resources were not available before the acquisition deadline"
                );
              const previous = selected.findLast(
                (item) => item.kind !== undefined && item.kind === candidate.kind
              );
              if (previous && candidate.resource.localeCompare(previous.resource) <= 0) continue;
              const directories = this.directories(candidate.resource, candidate.value);
              if (directories.some((directory) => held.has(directory))) continue;
              const acquired: string[] = [];
              let available = true;
              try {
                for (const directory of directories) {
                  await this.reapExpired(directory);
                  if (
                    !(await acquireLock(directory, id, {
                      runId: spec.runId,
                      resource: candidate.resource,
                      expiresAt,
                    }))
                  ) {
                    conflict = `Requested QA resource ${JSON.stringify(candidate.resource)} is already leased. ${await lockConflict(directory)}`;
                    available = false;
                    break;
                  }
                  acquired.push(directory);
                  held.add(directory);
                }
                if (available) {
                  selected.push(candidate);
                  if (await take(index + 1)) return true;
                  selected.pop();
                }
              } catch (error) {
                for (const directory of acquired.reverse()) {
                  held.delete(directory);
                  await releaseLock(directory, id);
                }
                throw error;
              }
              for (const directory of acquired.reverse()) {
                held.delete(directory);
                await releaseLock(directory, id);
              }
            }
            return false;
          };
          try {
            if (!(await take(0))) return undefined;
            signal?.throwIfAborted();
            return {
              id,
              runId: spec.runId,
              actor: spec.actor,
              expiresAt,
              resources: Object.fromEntries(
                selected.filter((c) => !c.kind).map((c) => [c.resource, c.value])
              ),
              allocations: selected
                .filter(
                  (c): c is Candidate & { kind: string; value: JsonObject } => c.kind !== undefined
                )
                .map((c) => ({ ...c })),
            };
          } catch (error) {
            for (const directory of held) await releaseLock(directory, id);
            throw error;
          }
        },
        signal,
        requests.length || timeoutMs > 0 ? deadline : undefined
      );
      if (result) return result;
      if (!requests.length && timeoutMs === 0) throw new Error(conflict);
      if (Date.now() >= deadline)
        throw new Error(
          "lease-timeout: QA resources were not available before the acquisition deadline"
        );
      await delay(Math.min(retryDelayMs, Math.max(1, deadline - Date.now())), undefined, {
        signal,
      });
      retryDelayMs = Math.min(retryDelayMs * 2, 1000);
    }
  }

  async release(lease: Lease): Promise<void> {
    if (!/^[a-f0-9-]{36}$/.test(lease.id)) throw new Error("Invalid local lease ID");
    await leaseTransaction(this.lockRoot, async () => {
      const resources = [
        ...Object.entries(lease.resources).map(([resource, value]) => ({ resource, value })),
        ...(lease.allocations ?? []),
      ];
      for (const { resource, value } of resources)
        for (const directory of this.directories(resource, value))
          await releaseLock(directory, lease.id);
    });
  }

  private async reapExpired(directory: string): Promise<void> {
    let owners: string[];
    try {
      await assertDirectory(directory);
      owners = await readdir(directory);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    }
    // All lease directory writers hold the transaction lock, so empty means abandoned.
    if (!owners.length) {
      await rmdir(directory);
      return;
    }
    if (owners.length !== 1 || !/^[a-f0-9-]{36}$/.test(owners[0]!)) return;
    const file = await open(join(directory, owners[0]!), noFollowRead);
    try {
      const parsed = expirySchema.safeParse(JSON.parse(await file.readFile("utf8")));
      if (parsed.success && parsed.data.expiresAt <= Date.now())
        await releaseLock(directory, owners[0]!);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    } finally {
      await file.close();
    }
  }

  private directories(resource: string, value: JsonObject[string]): string[] {
    return ["name-" + lockName(resource), "value-" + lockName(canonical(value))].map((key) =>
      join(this.lockRoot, "leases", key)
    );
  }
}
