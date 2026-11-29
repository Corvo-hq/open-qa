import { HookRegistry, type HookRegistryFactory } from "@corvo/qa/hooks";

export const createRegistry: HookRegistryFactory = () =>
  new HookRegistry().register("fixture.seed", async (_call, context, signal) => {
    signal?.throwIfAborted();
    return { vars: { fixtureId: `fixture-${context.runId}` } };
  });
