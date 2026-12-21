import { configDefaults, defineConfig } from "vitest/config";

const browserSuites =
  "src/{page-views,page-actions,page-lifecycle,expect,screen-tools,rendered-views}.test.ts";
declare module "vitest" {
  export interface ProvidedContext {
    isolation: "process" | "context";
  }
}

export default defineConfig({
  test: {
    // Browser integration files spawn multiple Chromium processes; the host CPU
    // count is not this workspace's budget on a shared CI runner.
    // This caps only this workspace; other Turbo test tasks keep their own limits.
    maxWorkers: 2,
    projects: [
      { test: { name: "stage", exclude: [...configDefaults.exclude, browserSuites] } },
      ...(["process", "context"] as const).map((isolation) => ({
        test: { name: isolation, include: [browserSuites], provide: { isolation } },
      })),
    ],
  },
});
