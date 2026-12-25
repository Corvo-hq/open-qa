import { readFile } from "node:fs/promises";
import { HookRegistry, type HookRegistryFactory } from "../../../apps/qa/src/hooks/registry.ts";

// Signing in is not under test: every view starts from a storageState file prepared by the
// runner. BENCH_STORAGE_STATE is its absolute path, so each lane can use its own session.
export const createRegistry: HookRegistryFactory = () =>
  new HookRegistry().register("session.restore", async (_call, context, signal) => {
    const path = process.env.BENCH_STORAGE_STATE;
    if (!path) throw new Error("Set BENCH_STORAGE_STATE to a Playwright storageState file");
    const state = JSON.parse(await readFile(path, { encoding: "utf8", signal }));
    const views = Object.values(context.stageViews).flatMap((byView) => Object.values(byView));
    return { storageStates: Object.fromEntries(views.map((view) => [view, state])) };
  });
