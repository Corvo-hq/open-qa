import { expect, test } from "@playwright/test";

test("Settings", async ({ page }) => {
  await page.goto("/");
  const categories = page.getByRole("navigation").filter({ has: page.getByRole("link", { name: "Customization" }) });
  const main = page.locator("#main-content");

  await test.step("1. From the dashboard click 'Settings' in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("button", { name: "Save Settings" })).toBeVisible();
  });

  await test.step("2. Click on 'Customization' in sidebar", async () => {
    await categories.getByRole("link", { name: "Customization" }).click();
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("Customization");
    await expect(page.getByRole("button", { name: "Save Settings" })).toBeVisible();
  });

  await test.step("3. Click on 'Registration' in sidebar", async () => {
    await categories.getByRole("link", { name: "Registration" }).click();
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("Registration");
    await expect(page.getByRole("button", { name: "Save Settings" })).toBeVisible();
  });

  await test.step("4. Click on 'Sorting' in sidebar", async () => {
    await categories.getByRole("link", { name: "Sorting" }).click();
    await expect(main.getByRole("heading", { level: 1 })).toHaveText("Sorting");
    await expect(page.getByRole("link", { name: "Create Sort Rule" })).toBeVisible();
  });
});
