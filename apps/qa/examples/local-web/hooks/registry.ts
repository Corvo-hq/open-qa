import { HookRegistry, type HookRegistryFactory } from "@corvo/qa/hooks";

export const createRegistry: HookRegistryFactory = () =>
  new HookRegistry().register("fixture.seed", async (_call, _context, signal) => {
    signal?.throwIfAborted();
    return { vars: { eventId: "workshop-01" } };
  });
