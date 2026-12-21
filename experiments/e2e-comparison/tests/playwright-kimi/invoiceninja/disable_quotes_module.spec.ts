import { expect, test } from "@playwright/test";

test("Disable Quotes Module", async ({ page }) => {
  await page.goto("/");

  await test.step("1. From the dashboard click the company logo on the top left", async () => {
    await page.getByRole("img", { name: "Company logo", exact: true }).click();

    await expect(page.getByText("Account Management", { exact: true })).toBeVisible();
  });

  await test.step("2. Click on 'Account Management' option", async () => {
    await page.getByText("Account Management", { exact: true }).click();

    await expect(
      page.getByRole("heading", { name: "Account Management", exact: true }),
    ).toBeVisible();
  });

  await test.step("3. Click on 'Enabled Modules' tab", async () => {
    await page.getByRole("link", { name: "Enabled Modules", exact: true }).click();

    await expect(
      page.getByRole("heading", { name: "Enabled Modules", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("switch").first()).toBeVisible();
  });

  await test.step("4. Click on the third toggle button ('Quotes') in 'Enabled Modules'", async () => {
    const thirdSwitch = page.getByRole("switch").nth(2);
    const quotesSetting = page.locator("dt").filter({ hasText: /^Quotes$/ }).locator("..");
    const quotesSwitch = quotesSetting.getByRole("switch");

    // This also waits for the persisted module settings rather than the switch skeleton.
    await expect(thirdSwitch).toBeChecked();
    await expect(quotesSwitch).toBeChecked();
    await thirdSwitch.click();

    await expect(thirdSwitch).not.toBeChecked();
    await expect(quotesSwitch).not.toBeChecked();
  });

  await test.step("5. Click on 'Save' button", async () => {
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByRole("link", { name: "Quotes", exact: true })).not.toBeVisible();
  });

  await test.step("6. Click on 'Dashboard' in the sidebar", async () => {
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Upcoming Quotes", exact: true }),
    ).not.toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Expired Quotes", exact: true }),
    ).not.toBeVisible();
  });
});
