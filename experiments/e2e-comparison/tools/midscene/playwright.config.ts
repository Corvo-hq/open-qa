import { defineConfig } from "@playwright/test";

// L2 Midscene: one generic spec turns each requirement step into aiAct + aiAssert.
export default defineConfig({
  testDir: "../../tests/midscene",
  timeout: 900_000,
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
