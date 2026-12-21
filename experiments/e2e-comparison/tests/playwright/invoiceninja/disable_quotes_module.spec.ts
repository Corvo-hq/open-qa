import { test, expect } from "@playwright/test";

test("Disable Quotes Module", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  const sidebar = page.getByRole("navigation").filter({ has: page.getByRole("link", { name: "Dashboard", exact: true }) });
  const quotesTerm = page.getByRole("main").getByRole("term").filter({ hasText: /^Quotes$/ });
  const quotesSwitch = quotesTerm.locator("xpath=following-sibling::*[1]").getByRole("switch");

  await test.step("1. From the dashboard click the company logo on the top left", async () => {
    await page.getByRole("button", { name: /Company logo/ }).click();
    await expect(page.getByRole("menuitem", { name: "Account Management" })).toBeVisible();
  });

  await test.step("2. Click on 'Account Management' option", async () => {
    await page.getByRole("menuitem", { name: "Account Management" }).click();
    await expect(page.getByRole("heading", { name: "Account Management", exact: true })).toBeVisible();
    await expect(page).toHaveURL(/account_management/);
  });

  await test.step("3. Click on 'Enabled Modules' tab", async () => {
    await page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name: "Enabled Modules" }).click();
    await expect(page.getByRole("main").getByRole("heading", { name: "Enabled Modules" })).toBeVisible();
    const switches = page.getByRole("main").getByRole("switch");
    await expect(switches.first()).toBeVisible();
    expect(await switches.count()).toBeGreaterThanOrEqual(3);
  });

  await test.step("4. Click on the third toggle button ('Quotes') in 'Enabled Modules'", async () => {
    const third = page.getByRole("main").getByRole("switch").nth(2);
    // The third toggle is the one labelled "Quotes".
    await expect(quotesSwitch).toBeVisible();
    expect(await third.evaluate((el, q) => el === q, await quotesSwitch.elementHandle())).toBe(true);
    await expect(quotesSwitch).toHaveAttribute("aria-checked", "true");
    await third.click();
    await expect(quotesSwitch).toHaveAttribute("aria-checked", "false");
  });

  await test.step("5. Click on 'Save' button", async () => {
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(sidebar.getByRole("link", { name: "Dashboard", exact: true })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "Quotes", exact: true })).toHaveCount(0);
  });

  await test.step("6. Click on 'Dashboard' in the sidebar", async () => {
    await sidebar.getByRole("link", { name: "Dashboard", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    // Make sure the dashboard panels have rendered before checking that the quote panels are gone.
    await expect(page.getByRole("heading", { name: "Upcoming Invoices" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Upcoming Recurring Invoices" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Upcoming Quotes" })).toBeHidden();
    await expect(page.getByRole("heading", { name: "Expired Quotes" })).toBeHidden();
  });
});
