import { defineHook } from "@corvo/qa/hooks";

export const ready = defineHook(async ({ vars, run, signal }) => {
  signal.throwIfAborted();
  return { ready: true, fixtureId: vars.fixtureId ?? "", marker: run.marker };
});

export const reset = defineHook(async ({ vars, signal }) => {
  signal.throwIfAborted();
  if (!vars.ready) throw new Error("Fixture was not prepared");
});
