import { defineConfig } from "@playwright/test";

// L0 and L1 share this runner; the harness passes the spec, auth and output dir.
export default defineConfig({
  testDir: "../../tests",
  timeout: 90_000,
  retries: 0,
  workers: 1,
  reporter: [
    ["list"],
    [
      "playwright-ctrf-json-reporter",
      { outputFile: "ctrf.json", outputDir: process.env.CTRF_DIR ?? "../../results/scratch" },
    ],
  ],
  use: {
    baseURL: process.env.BASE_URL ?? "http://localhost:8080",
    storageState: process.env.STORAGE_STATE,
    trace: "retain-on-failure",
  },
  outputDir: process.env.CTRF_DIR ? `${process.env.CTRF_DIR}/artifacts` : "../../results/scratch/artifacts",
});
