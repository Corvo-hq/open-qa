import { test, expect } from "@playwright/test";

test("Stop Recurring Invoice", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  const table = page.getByRole("main").getByRole("table");
  const invoiceRow = table.getByRole("row").filter({ has: page.getByRole("link", { name: "123456", exact: true }) });
  // The bulk "Actions" button above the table (each row also has its own "Actions" button).
  const bulkActions = page.getByRole("main").getByRole("button", { name: "Actions" }).first();

  await test.step("1. From the dashboard click 'Recurring Invoices' in the sidebar", async () => {
    await page.getByRole("navigation").getByRole("link", { name: "Recurring Invoices", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Recurring Invoices", exact: true })).toBeVisible();
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Number" })).toBeVisible();
    await expect(invoiceRow).toHaveCount(1);
  });

  await test.step("2. Check the checkbox of recurring invoice number '123456' in the table", async () => {
    await expect(bulkActions).toBeDisabled();
    const checkbox = invoiceRow.getByRole("checkbox");
    await checkbox.check();
    await expect(checkbox).toBeChecked();
    await expect(bulkActions).toBeEnabled();
  });

  await test.step("3. Click on the 'Actions' dropdown button", async () => {
    await bulkActions.click();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  });

  await test.step("4. Click on the 'Stop' button", async () => {
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    const headers = (await table.getByRole("columnheader").allTextContents()).map((h) => h.trim());
    const statusIdx = headers.indexOf("Status");
    expect(statusIdx).toBeGreaterThanOrEqual(0);
    await expect(invoiceRow.getByRole("cell").nth(statusIdx)).toHaveText("Paused");
  });

  await test.step("5. Click on 'Dashboard' in the sidebar", async () => {
    await page.getByRole("navigation").getByRole("link", { name: "Dashboard", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    const heading = page.getByRole("heading", { name: "Upcoming Recurring Invoices" });
    await expect(heading).toBeVisible();
    const panel = heading.locator("xpath=ancestor::*[.//table][1]");
    const panelTable = panel.getByRole("table");
    await expect(panelTable).toBeVisible();
    // No invoices listed: the body has no invoice links, just the empty-state row.
    await expect(panelTable.getByText("No records found")).toBeVisible();
    await expect(panelTable.getByRole("link")).toHaveCount(0);
  });
});
