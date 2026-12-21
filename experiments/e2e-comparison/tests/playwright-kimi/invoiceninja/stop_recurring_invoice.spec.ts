import { expect, test } from "@playwright/test";

test("Stop Recurring Invoice", async ({ page }) => {
  await page.goto("/");

  await test.step("1. From the dashboard click 'Recurring Invoices' in the sidebar", async () => {
    await page.getByRole("link", { name: "Recurring Invoices", exact: true }).click();

    await expect(
      page.getByRole("heading", { name: "Recurring Invoices", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("table")).toBeVisible();
  });

  const invoiceLink = page.getByRole("link", { name: "123456", exact: true });
  const invoiceRow = page.getByRole("row").filter({ has: invoiceLink });
  const bulkActions = page.getByRole("button", { name: "Actions", exact: true }).first();

  await test.step("2. Check the checkbox of recurring invoice number '123456' in the table", async () => {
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

    await expect(invoiceRow.getByText("Paused", { exact: true })).toBeVisible();
    await expect(invoiceRow.getByText("Pending", { exact: true })).toHaveCount(0);
  });

  await test.step("5. Click on 'Dashboard' in the sidebar", async () => {
    await page.getByRole("link", { name: "Dashboard", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Dashboard", exact: true })).toBeVisible();
    const upcomingHeading = page.getByRole("heading", {
      name: "Upcoming Recurring Invoices",
      exact: true,
    });
    await expect(upcomingHeading).toBeVisible();
    const upcomingPanel = upcomingHeading.locator("xpath=ancestor::div[.//table][1]");
    await expect(upcomingPanel.getByText("No records found", { exact: true })).toBeVisible();
    await expect(upcomingPanel.locator("tbody").getByRole("link")).toHaveCount(0);
  });
});
