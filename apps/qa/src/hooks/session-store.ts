import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { jsonObjectSchema } from "@corvo/qa-engine/protocol";
import type { CachedSession } from "./session-cache.ts";

const sessionSchema = z.object({ expiresAt: z.number().finite(), storageState: jsonObjectSchema });

// Only known local paths cross the hook error boundary, never cache contents.
export class SessionCacheError extends Error {
  constructor(path: string, directory = false) {
    super(
      directory
        ? `Session cache directory must be private (0700): ${path}. Fix its ownership and permissions, then retry.`
        : `Cannot read private session cache: ${path}. Delete this file and retry.`
    );
  }
}

export interface SessionStore {
  read(key: string): Promise<CachedSession | undefined>;
  write(key: string, session: CachedSession, signal?: AbortSignal): Promise<void>;
  remove(key: string): Promise<void>;
}

export class FileSessionStore implements SessionStore {
  private readonly directory: string;
  constructor(directory?: string) {
    this.directory = directory ?? join(homedir(), ".open-qa", "sessions");
  }

  async read(key: string): Promise<CachedSession | undefined> {
    return this.readLocal(key);
  }

  private async readLocal(key: string): Promise<CachedSession | undefined> {
    if (!(await this.checkDirectory())) return undefined;
    let file;
    try {
      file = await open(this.path(key), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !privateMode(stat, 0o600))
        throw new Error("Session cache file must be private (0600)");
      const parsed = sessionSchema.safeParse(JSON.parse(await file.readFile("utf8")));
      if (!parsed.success) throw new Error("Invalid session cache");
      return parsed.data;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      // Causes can contain credentials or cache contents.
      throw new SessionCacheError(this.path(key));
    } finally {
      await file?.close();
    }
  }

  async write(key: string, session: CachedSession, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.checkDirectory();
    const temporary = join(this.directory, `.${this.hash(key)}.${randomUUID()}.tmp`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(session));
        await file.sync();
      } finally {
        await file.close();
      }
      signal?.throwIfAborted();
      await rename(temporary, this.path(key));
      if (signal?.aborted) {
        await this.remove(key);
        signal.throwIfAborted();
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async remove(key: string): Promise<void> {
    if (await this.checkDirectory()) await rm(this.path(key), { force: true });
  }

  private async checkDirectory(): Promise<boolean> {
    try {
      const stat = await lstat(this.directory);
      if (!stat.isDirectory() || !privateMode(stat, 0o700))
        throw new Error("Session cache directory must be private (0700)");
      return true;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      // Causes can contain credentials or cache contents.
      throw new SessionCacheError(this.directory, true);
    }
  }

  private hash(key: string): string {
    return createHash("sha256").update(key).digest("hex");
  }

  private path(key: string): string {
    return join(this.directory, `${this.hash(key)}.json`);
  }
}

function privateMode(stat: { mode: number; uid: number }, mode: number): boolean {
  return (stat.mode & 0o7777) === mode && (!process.getuid || stat.uid === process.getuid());
}
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
