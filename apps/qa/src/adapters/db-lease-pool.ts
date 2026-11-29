import { StaleLeaseError } from "@corvo/qa-engine";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { PoolClient } from "pg";
import type { Lease, LeasePool, LeaseSpec } from "@corvo/qa-engine";
import { jsonObjectSchema, type JsonObject } from "@corvo/qa-engine/protocol";
import { QaDatabase, publicId, assertPostgresText } from "../db/database";
import { assertFence, type LeaseFence } from "../db/fencing";
import { lockResources, type ResourceReference } from "../db/resources";

export interface DbLease extends Lease, LeaseFence {
  expiresAt: number;
}
export type ResourceResolver = (secretRef: string, signal?: AbortSignal) => Promise<JsonObject>;
const duration = z.number().int().positive().max(2_147_483_647);
const specSchema = z.object({
  runId: publicId,
  actor: z.string().min(1),
  resources: z.array(publicId).max(100),
  requests: z
    .array(
      z.object({
        actor: z.string().min(1),
        kind: publicId,
        count: z.number().int().positive().max(100).default(1),
      })
    )
    .max(100)
    .default([]),
  ttlMs: duration.default(3_600_000),
  timeoutMs: z.number().int().nonnegative().max(2_147_483_647).optional(),
});
type Assignment = { resource: string; actor: string; kind?: string };
type LeaseRow = {
  id: string;
  run_id: string;
  actor: string;
  owner: string;
  epoch: string;
  state: string;
  expires_at: Date;
  allocations: Assignment[];
};
function fence(lease: Lease): LeaseFence {
  const parsed = z
    .object({
      id: z.uuid(),
      owner: z.string().min(1),
      epoch: z.string().regex(/^[1-9][0-9]*$/),
      runId: publicId,
    })
    .safeParse(lease);
  if (!parsed.success) throw new StaleLeaseError();
  return parsed.data;
}
export class DbLeasePool implements LeasePool {
  private readonly emptyLeases = new WeakSet<Lease>();
  constructor(
    private readonly db: QaDatabase,
    private readonly project: string,
    private readonly owner: string,
    private readonly resolveResource: ResourceResolver,
    private readonly authorize?: (client: PoolClient) => Promise<unknown>
  ) {
    publicId.parse(project);
    z.string().min(1).parse(owner);
    assertPostgresText(owner);
  }
  async acquire(input: LeaseSpec, signal?: AbortSignal): Promise<DbLease> {
    signal?.throwIfAborted();
    const spec = specSchema.parse(input);
    assertPostgresText(spec);
    if (!spec.resources.length && !spec.requests.length) {
      const lease: DbLease = {
        id: randomUUID(),
        runId: spec.runId,
        actor: spec.actor,
        owner: this.owner,
        epoch: "0",
        expiresAt: Date.now() + spec.ttlMs,
        resources: {},
        allocations: [],
      };
      this.emptyLeases.add(lease);
      return lease;
    }
    const deadline = performance.now() + (spec.timeoutMs ?? (spec.requests.length ? 600_000 : 0));
    let backoff = 25;
    for (;;) {
      signal?.throwIfAborted();
      const result = await this.db.transaction(async (client) => {
        await this.authorize?.(client);
        if (!(await lockResources(client, this.project))) return undefined;
        const { rows: resources } = await client.query<ResourceReference>(
          `SELECT id,kind,canonical_id AS "canonicalId",secret_ref AS "secretRef" FROM qa.lease_resources WHERE project_id=$1 ORDER BY id`,
          [this.project]
        );
        const { rows: claims } = await client.query<{ identity: string }>(
          "SELECT identity FROM qa.lease_claims WHERE project_id=$1",
          [this.project]
        );
        const held = new Set(claims.map((c) => c.identity));
        const slots: { actor: string; kind?: string; candidates: ResourceReference[] }[] = [];
        for (const name of new Set(spec.resources)) {
          const resource = resources.find((r) => r.id === name);
          if (!resource) throw new Error("Requested QA resource is not configured");
          slots.push({ actor: spec.actor, candidates: [resource] });
        }
        for (const request of spec.requests) {
          const candidates = resources.filter((r) => r.kind === request.kind);
          if (new Set(candidates.map((c) => c.canonicalId)).size < request.count)
            throw new Error("Insufficient QA pool capacity");
          for (let i = 0; i < request.count; i++)
            slots.push({ actor: request.actor, kind: request.kind, candidates });
        }
        if (slots.length > 100) throw new Error("Too many QA resource requests");
        slots.sort((a, b) => a.candidates.length - b.candidates.length);
        // Bipartite matching over canonical identities avoids exponential backtracking.
        const matches = new Map<string, { index: number; resource: ResourceReference }>();
        const choose = (index: number, visited: Set<string>): boolean => {
          signal?.throwIfAborted();
          for (const r of slots[index]!.candidates) {
            if (
              held.has(`name:${r.id}`) ||
              held.has(`canonical:${r.canonicalId}`) ||
              visited.has(r.canonicalId)
            )
              continue;
            visited.add(r.canonicalId);
            const previous = matches.get(r.canonicalId);
            if (!previous || choose(previous.index, visited)) {
              matches.set(r.canonicalId, { index, resource: r });
              return true;
            }
          }
          return false;
        };
        for (let i = 0; i < slots.length; i++) if (!choose(i, new Set())) return undefined;
        const selected = [...matches.values()]
          .sort((a, b) => a.index - b.index)
          .map(({ index, resource }) => ({
            assignment: {
              resource: resource.id,
              actor: slots[index]!.actor,
              ...(slots[index]!.kind ? { kind: slots[index]!.kind } : {}),
            } as Assignment,
            resource,
          }));
        signal?.throwIfAborted();
        const id = randomUUID();
        const { rows } = await client.query<LeaseRow>(
          `INSERT INTO qa.leases(project_id,id,run_id,actor,owner,expires_at,allocations)
          VALUES($1,$2,$3,$4,$5,clock_timestamp()+$6 * interval '1 millisecond',$7) RETURNING *`,
          [
            this.project,
            id,
            spec.runId,
            spec.actor,
            this.owner,
            spec.ttlMs,
            JSON.stringify(selected.map((s) => s.assignment)),
          ]
        );
        for (const s of selected)
          for (const key of [`name:${s.resource.id}`, `canonical:${s.resource.canonicalId}`])
            await client.query(
              "INSERT INTO qa.lease_claims(project_id,identity,lease_id) VALUES($1,$2,$3)",
              [this.project, key, id]
            );
        signal?.throwIfAborted();
        return { row: rows[0]!, selected };
      });
      if (result) {
        const { row, selected } = result;
        const token = {
          id: row.id,
          runId: row.run_id,
          actor: row.actor,
          owner: row.owner,
          epoch: row.epoch,
          expiresAt: row.expires_at.getTime(),
        };
        try {
          const resolved = await Promise.all(
            selected.map(async (s) => {
              const value = jsonObjectSchema.safeParse(
                await this.resolveResource(s.resource.secretRef, signal)
              );
              if (!value.success) throw new Error("Invalid resolved QA resource");
              return { ...s.assignment, value: value.data };
            })
          );
          signal?.throwIfAborted();
          await this.db.transaction(async (client) => {
            await this.authorize?.(client);
            await assertFence(client, this.project, token);
          });
          return {
            ...token,
            resources: Object.fromEntries(
              resolved.filter((s) => !s.kind).map((s) => [s.resource, s.value])
            ),
            allocations: resolved.filter((s): s is typeof s & { kind: string } => !!s.kind),
          };
        } catch {
          // No stage was handed to this caller. Release only a still-current lease; expired ones stay fenced.
          await this.db.transaction(async (client) => {
            const released = await client.query(
              `UPDATE qa.leases SET state='released' WHERE project_id=$1 AND id=$2 AND epoch=$3
              AND state='active' AND expires_at > clock_timestamp() RETURNING id`,
              [this.project, token.id, token.epoch]
            );
            if (released.rowCount)
              await client.query(
                "DELETE FROM qa.lease_claims WHERE project_id=$1 AND lease_id=$2",
                [this.project, token.id]
              );
          });
          throw new Error("QA resource resolution failed or lease expired before delivery");
        }
      }
      if (performance.now() >= deadline)
        throw new Error("lease-timeout: QA resources are leased or quarantined");
      await delay(Math.min(backoff, Math.max(1, deadline - performance.now())), undefined, {
        signal,
      });
      backoff = Math.min(backoff * 2, 500);
    }
  }
  async renew(lease: Lease, ttlMs: number): Promise<DbLease> {
    duration.parse(ttlMs);
    if (this.emptyLeases.has(lease)) {
      const renewed: DbLease = { ...(lease as DbLease), expiresAt: Date.now() + ttlMs };
      this.emptyLeases.add(renewed);
      return renewed;
    }
    const token = this.owned(lease);
    const expiresAt = await this.db.transaction(async (client) => {
      await this.authorize?.(client);
      await assertFence(client, this.project, token);
      const { rows } = await client.query<{ expires_at: Date }>(
        `UPDATE qa.leases SET expires_at=clock_timestamp()+$3 * interval '1 millisecond'
        WHERE project_id=$1 AND id=$2 RETURNING expires_at`,
        [this.project, token.id, ttlMs]
      );
      return rows[0]!.expires_at.getTime();
    });
    return { ...lease, ...token, expiresAt };
  }
  async release(lease: Lease): Promise<void> {
    if (this.emptyLeases.has(lease)) return;
    const token = this.owned(lease);
    await this.db.transaction(async (client) => {
      await this.authorize?.(client);
      const { rows } = await client.query<LeaseRow>(
        "SELECT * FROM qa.leases WHERE project_id=$1 AND id=$2 FOR UPDATE",
        [this.project, token.id]
      );
      const row = rows[0];
      if (
        row?.state === "released" &&
        row.owner === token.owner &&
        row.epoch === token.epoch &&
        row.run_id === token.runId
      )
        return;
      await assertFence(client, this.project, token);
      await client.query("UPDATE qa.leases SET state='released' WHERE project_id=$1 AND id=$2", [
        this.project,
        token.id,
      ]);
      await client.query("DELETE FROM qa.lease_claims WHERE project_id=$1 AND lease_id=$2", [
        this.project,
        token.id,
      ]);
    });
  }
  async quarantineExpired(): Promise<number> {
    const result = await this.db.pool.query(
      `UPDATE qa.leases SET state='quarantined', epoch=nextval('qa.leases_epoch_seq')
      WHERE project_id=$1 AND state='active' AND expires_at <= clock_timestamp()`,
      [this.project]
    );
    return result.rowCount ?? 0;
  }
  async quarantinedCount(): Promise<number> {
    const { rows } = await this.db.pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM qa.leases WHERE project_id=$1 AND state='quarantined'",
      [this.project]
    );
    return rows[0]!.count;
  }
  async recover(id: string, stopAndRevoke: () => Promise<void>): Promise<void> {
    const token = await this.db.transaction(async (client) => {
      const { rows } = await client.query<{ epoch: string }>(
        `UPDATE qa.leases SET epoch=nextval('qa.leases_epoch_seq')
        WHERE project_id=$1 AND id=$2 AND state='quarantined' RETURNING epoch`,
        [this.project, id]
      );
      if (!rows[0]) throw new Error("Lease must be quarantined before recovery");
      return rows[0].epoch;
    });
    // Revoke the old stage's capabilities and confirm termination before deleting any claim.
    await stopAndRevoke();
    await this.db.transaction(async (client) => {
      const result = await client.query(
        `UPDATE qa.leases SET state='released' WHERE project_id=$1 AND id=$2 AND epoch=$3 AND state='quarantined' RETURNING id`,
        [this.project, id, token]
      );
      if (!result.rowCount) throw new Error("Stale lease recovery token");
      await client.query("DELETE FROM qa.lease_claims WHERE project_id=$1 AND lease_id=$2", [
        this.project,
        id,
      ]);
    });
  }
  private owned(lease: Lease) {
    const token = fence(lease);
    if (token.owner !== this.owner) throw new StaleLeaseError();
    return token;
  }
}
