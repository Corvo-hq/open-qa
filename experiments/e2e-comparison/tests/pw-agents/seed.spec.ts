// Seed for Playwright Test Agents: starts signed in (storageState from the harness) on the home page.
import { test } from "@playwright/test";

test("seed", async ({ page }) => {
  await page.goto("/");
});
