import type { HookCall, HookContext, HookResult, HookRunner } from "../ports";

export class FakeHooks implements HookRunner {
  readonly calls: {
    hook: string;
    params?: HookCall["params"];
    context: Omit<HookContext, "stage" | "progress">;
  }[] = [];
  constructor(private readonly handler?: HookRunner["run"]) {}
  async run(
    call: HookCall,
    context: HookContext,
    signal?: AbortSignal
  ): Promise<HookResult | void> {
    signal?.throwIfAborted();
    const { stage: _stage, progress: _progress, ...input } = context;
    this.calls.push({ ...structuredClone(call), context: structuredClone(input) });
    return this.handler?.(call, context, signal);
  }
}
