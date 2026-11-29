import {
  replayCacheKey,
  parseReplayCacheId,
  replayCacheKeySchema,
  replayCacheDraftSchema,
  replayCacheEntrySchema,
  approveReplayCache,
  rejectReplayCache,
  SecretRedactor,
  type CacheReview,
  type ReplayCache,
  type ReplayCacheDraft,
  type ReplayCacheEntry,
  type ReplayCacheKey,
} from "@corvo/qa-engine";
import { assertPostgresText, publicId, type QaDatabase } from "../db/database";

export class PgReplayCache implements ReplayCache {
  private readonly projectId: string;
  constructor(
    private readonly db: QaDatabase,
    projectId: string,
    private readonly redactor = new SecretRedactor()
  ) {
    this.projectId = publicId.parse(projectId);
  }
  async append(input: ReplayCacheDraft): Promise<ReplayCacheEntry> {
    const draft = replayCacheDraftSchema.parse(input);
    assertPostgresText(draft);
    const key = replayCacheKey(draft.key);
    return this.db.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1046))", [
        JSON.stringify([this.projectId, key]),
      ]);
      const result = await client.query<{ version: number; entry: unknown }>(
        "SELECT version,entry FROM qa.cache_entries WHERE project_id=$1 AND cache_key=$2 ORDER BY version DESC LIMIT 1",
        [this.projectId, key]
      );
      if (
        result.rows[0]?.entry &&
        replayCacheEntrySchema.parse(result.rows[0].entry).approval === "pending"
      )
        throw new Error("Cache review is pending");
      if (draft.healing) {
        const active = await client.query<{ version: number }>(
          "SELECT version FROM qa.cache_entries WHERE project_id=$1 AND cache_key=$2 AND COALESCE(entry->>'approval','') NOT IN ('pending','rejected') ORDER BY version DESC LIMIT 1",
          [this.projectId, key]
        );
        if (active.rows[0]?.version !== draft.healing.sourceVersion)
          throw new Error("Healing source was superseded");
      }
      const entry = replayCacheEntrySchema.parse({
        ...draft,
        version: (result.rows[0]?.version ?? 0) + 1,
      });
      await client.query(
        "INSERT INTO qa.cache_entries (project_id,cache_key,version,entry) VALUES ($1,$2,$3,$4::jsonb)",
        [this.projectId, key, entry.version, JSON.stringify(entry)]
      );
      return entry;
    });
  }
  async latest(key: ReplayCacheKey): Promise<ReplayCacheEntry | undefined> {
    const entries = await this.read(key, true);
    return entries[0];
  }
  async history(key: ReplayCacheKey): Promise<ReplayCacheEntry[]> {
    return this.read(key, false);
  }
  async pending(input?: ReplayCacheKey): Promise<ReplayCacheEntry[]> {
    const key = input ? replayCacheKey(replayCacheKeySchema.parse(input)) : undefined;
    const { rows } = await this.db.pool.query<{ entry: unknown }>(
      `SELECT entry FROM (SELECT DISTINCT ON (cache_key) entry FROM qa.cache_entries WHERE project_id=$1 ${key ? "AND cache_key=$2" : ""} ORDER BY cache_key,version DESC) latest WHERE entry->>'approval'='pending'`,
      key ? [this.projectId, key] : [this.projectId]
    );
    return rows.map(({ entry }) => replayCacheEntrySchema.parse(entry));
  }
  async approve(id: string, review?: CacheReview): Promise<ReplayCacheEntry> {
    return this.review(id, (entry) => approveReplayCache(entry, this.redactor, review));
  }
  async reject(id: string, rejectedBy = "local"): Promise<ReplayCacheEntry> {
    return this.review(id, (entry) => rejectReplayCache(entry, rejectedBy));
  }
  private async review(
    id: string,
    decide: (entry: ReplayCacheEntry) => ReplayCacheEntry
  ): Promise<ReplayCacheEntry> {
    const { digest, version } = parseReplayCacheId(id);
    return this.db.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1046))", [
        JSON.stringify([this.projectId, digest]),
      ]);
      const { rows } = await client.query<{ entry: unknown }>(
        "SELECT entry FROM qa.cache_entries WHERE project_id=$1 AND cache_key=$2 ORDER BY version DESC LIMIT 1",
        [this.projectId, digest]
      );
      const entry = rows[0] ? replayCacheEntrySchema.parse(rows[0].entry) : undefined;
      if (!entry || entry.version !== version || replayCacheKey(entry.key) !== digest)
        throw new Error("Cache version was superseded or does not exist");
      const approved = decide(entry);
      await client.query(
        "UPDATE qa.cache_entries SET entry=$4::jsonb WHERE project_id=$1 AND cache_key=$2 AND version=$3",
        [this.projectId, digest, version, JSON.stringify(approved)]
      );
      return approved;
    });
  }
  private async read(input: ReplayCacheKey, latest: boolean): Promise<ReplayCacheEntry[]> {
    const key = replayCacheKey(replayCacheKeySchema.parse(input));
    const { rows } = await this.db.pool.query<{ entry: unknown }>(
      `SELECT entry FROM qa.cache_entries WHERE project_id=$1 AND cache_key=$2 ${latest ? "AND COALESCE(entry->>'approval','') NOT IN ('pending','rejected')" : ""} ORDER BY version ${latest ? "DESC LIMIT 1" : "ASC"}`,
      [this.projectId, key]
    );
    return rows.map(({ entry }) => {
      const parsed = replayCacheEntrySchema.parse(entry);
      if (replayCacheKey(parsed.key) !== key) throw new Error("Invalid replay cache key");
      return parsed;
    });
  }
}
