import type { HookContext, StageClient } from "@corvo/qa-engine";
import type { JsonObject } from "@corvo/qa-engine/protocol";

export type HookStage = Omit<StageClient, "events" | "setStep" | "fire">;
export interface HookInput extends Omit<HookContext, "stage" | "progress"> {
  run: { id: string; marker: string; attempt: 1 | 2 };
  lease: JsonObject;
  params: JsonObject;
  signal: AbortSignal;
  stage: HookStage;
  browser: {
    // Session data stays in the host; only an acknowledgement reaches the worker.
    signIn(actor: string | { id: string }, account: string): Promise<void>;
  };
}
export type Hook = (context: HookInput) => Promise<JsonObject | void>;

export function defineHook(hook: Hook): Hook {
  return hook;
}

export { HookRegistry } from "./registry.ts";
export type {
  HostHook,
  HookServices,
  HookRegistryFactory,
  HookRegistryOptions,
} from "./registry.ts";
export type { HookCall, HookContext, HookResult } from "@corvo/qa-engine";

export { FileHookRunner } from "./runner.ts";
export type { FileHookRunnerOptions } from "./runner.ts";
export { SessionCache, SESSION_EXPIRY_MARGIN_MS } from "./session-cache.ts";
export type { CachedSession } from "./session-cache.ts";
export { SessionCacheError } from "./session-store.ts";
