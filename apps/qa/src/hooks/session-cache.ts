import type { JsonObject } from "@corvo/qa-engine/protocol";
import { FileSessionStore, type SessionStore } from "./session-store.ts";

export interface CachedSession {
  expiresAt: number;
  storageState: JsonObject;
}
export const SESSION_EXPIRY_MARGIN_MS = 5 * 60_000;

// Leases serialize logins for one account across processes. Tests can use a memory-only store.
export class SessionCache {
  private readonly sessions = new Map<string, CachedSession>();
  constructor(
    private readonly now: () => number = Date.now,
    private readonly store: SessionStore | null = new FileSessionStore()
  ) {}

  async getOrCreate(
    target: string,
    account: string,
    login: (signal?: AbortSignal) => Promise<CachedSession>,
    signal?: AbortSignal,
    validate?: (session: CachedSession, signal?: AbortSignal) => Promise<boolean>
  ): Promise<CachedSession> {
    signal?.throwIfAborted();
    const key = this.key(target, account);
    const cached = this.store ? await this.store.read(key) : this.sessions.get(key);
    signal?.throwIfAborted();
    if (cached && cached.expiresAt - SESSION_EXPIRY_MARGIN_MS > this.now()) {
      const valid = !validate || (await validate(structuredClone(cached), signal));
      signal?.throwIfAborted();
      if (valid) return structuredClone(cached);
    }
    await this.invalidate(target, account);
    const session = await login(signal);
    signal?.throwIfAborted();
    if (!Number.isFinite(session.expiresAt) || session.expiresAt <= this.now())
      throw new Error("Sign-in returned an expired session");
    if (this.store) await this.store.write(key, session, signal);
    else this.sessions.set(key, structuredClone(session));
    return structuredClone(session);
  }

  async invalidate(target: string, account: string): Promise<void> {
    const key = this.key(target, account);
    if (this.store) await this.store.remove(key);
    this.sessions.delete(key);
  }

  private key(target: string, account: string): string {
    return JSON.stringify([new URL(target).origin, account]);
  }
}
