import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Distribution and release scripts use node:test, run by test:distribution.
    exclude: [...configDefaults.exclude, "scripts/**/*.test.mjs"],
    // Each file can spawn stages, hook workers and Chromium. Shared CI runners
    // report the host CPU count, so Vitest's CPU-based default oversubscribes it.
    // This caps only this workspace; other Turbo test tasks keep their own limits.
    maxWorkers: 2,
    testTimeout: 20_000,
    // A PostgreSQL fixture's teardown removes its container, which may take 30s.
    hookTimeout: 40_000,
  },
});
