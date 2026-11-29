import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Browser integration files spawn multiple Chromium processes; the host CPU
    // count is not this workspace's budget on a shared CI runner.
    // This caps only this workspace; other Turbo test tasks keep their own limits.
    maxWorkers: 2,
  },
});
