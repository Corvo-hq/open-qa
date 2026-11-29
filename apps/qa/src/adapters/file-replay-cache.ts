import { open, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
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
import {
  assertDirectory,
  atomicWrite,
  ensureDirectory,
  hasCode,
  noFollowRead,
  withRunLock,
} from "./local-files";

export class FileReplayCache implements ReplayCache {
  private readonly root: string;
  constructor(
    root = ".qa",
    private readonly redactor = new SecretRedactor()
  ) {
    this.root = resolve(root);
  }
  async append(input: ReplayCacheDraft): Promise<ReplayCacheEntry> {
    const draft = replayCacheDraftSchema.parse(input);
    const digest = replayCacheKey(draft.key);
    return withRunLock(this.root, `cache_${digest}`, async () => {
      const directory = join(this.root, "cache");
      await ensureDirectory(directory);
      const history = await this.history(draft.key);
      if (history.at(-1)?.approval === "pending") throw new Error("Cache review is pending");
      if (
        draft.healing &&
        history.findLast((entry) => entry.approval !== "pending" && entry.approval !== "rejected")
          ?.version !== draft.healing.sourceVersion
      )
        throw new Error("Healing source was superseded");
      const entry = replayCacheEntrySchema.parse({
        ...draft,
        version: (history.at(-1)?.version ?? 0) + 1,
      });
      await atomicWrite(
        join(directory, `${digest}.json`),
        JSON.stringify([...history, entry]) + "\n"
      );
      return entry;
    });
  }
  async latest(key: ReplayCacheKey): Promise<ReplayCacheEntry | undefined> {
    return (await this.history(key)).findLast(
      (entry) => entry.approval !== "pending" && entry.approval !== "rejected"
    );
  }
  async pending(key?: ReplayCacheKey): Promise<ReplayCacheEntry[]> {
    if (key) {
      const latest = (await this.history(key)).at(-1);
      return latest?.approval === "pending" ? [latest] : [];
    }
    try {
      await assertDirectory(this.root);
      await assertDirectory(join(this.root, "cache"));
      const result: ReplayCacheEntry[] = [];
      for (const name of (await readdir(join(this.root, "cache"))).sort()) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const entries = await this.read(name.slice(0, -5));
        const latest = entries.at(-1);
        if (latest?.approval === "pending") result.push(latest);
      }
      return result;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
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
    return withRunLock(this.root, `cache_${digest}`, async () => {
      const entries = await this.read(digest);
      const entry = entries.at(-1);
      if (!entry || entry.version !== version)
        throw new Error("Cache version was superseded or does not exist");
      const approved = decide(entry);
      entries[entries.length - 1] = approved;
      await atomicWrite(join(this.root, "cache", `${digest}.json`), JSON.stringify(entries) + "\n");
      return approved;
    });
  }
  async history(input: ReplayCacheKey): Promise<ReplayCacheEntry[]> {
    return this.read(replayCacheKey(replayCacheKeySchema.parse(input)));
  }
  private async read(digest: string): Promise<ReplayCacheEntry[]> {
    let handle;
    try {
      await assertDirectory(this.root);
      await assertDirectory(join(this.root, "cache"));
      handle = await open(join(this.root, "cache", `${digest}.json`), noFollowRead);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
    try {
      const entries = z
        .array(replayCacheEntrySchema)
        .parse(JSON.parse(await handle.readFile("utf8")));
      if (
        entries.some((entry, i) => entry.version !== i + 1 || replayCacheKey(entry.key) !== digest)
      )
        throw new Error("Invalid replay cache history");
      return entries;
    } finally {
      await handle.close();
    }
  }
}
