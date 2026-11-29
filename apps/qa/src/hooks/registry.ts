import type { HookCall, HookContext, HookResult } from "@corvo/qa-engine";
import type { JsonObject } from "@corvo/qa-engine/protocol";

export type HostHook = (
  call: HookCall,
  context: HookContext,
  signal?: AbortSignal
) => Promise<HookResult | void>;
export interface HookServices {
  signIn?: (
    context: HookContext,
    actor: string,
    account: string,
    signal?: AbortSignal
  ) => Promise<Record<string, JsonObject>>;
  lease?: (context: HookContext, actor: string) => JsonObject;
  setup?: (env: NodeJS.ProcessEnv) => Record<string, string>;
  doctor?: (target?: string) => string[];
  publicError?: (error: unknown) => string | undefined;
}
export interface HookRegistryOptions {
  env?: NodeJS.ProcessEnv;
}
export type HookRegistryFactory = (options: HookRegistryOptions) => HookRegistry;

export class HookRegistry {
  private readonly hooks = new Map<string, HostHook>();
  constructor(readonly services: HookServices = {}) {}

  register(name: string, hook: HostHook): this {
    if (!/^[a-zA-Z][\w-]*\.[a-zA-Z_$][\w$-]*$/.test(name))
      throw new Error(`Invalid hook name: ${name}`);
    if (this.hooks.has(name)) throw new Error(`Duplicate hook name: ${name}`);
    this.hooks.set(name, hook);
    return this;
  }

  get(name: string): HostHook | undefined {
    return this.hooks.get(name);
  }

  names(): string[] {
    return [...this.hooks.keys()];
  }
}
