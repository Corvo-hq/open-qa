import { test, expect, type Page } from "@playwright/test";

const definitionOf = (page: Page, term: string) =>
  page
    .getByRole("main")
    .getByRole("term")
    .filter({ hasText: new RegExp(`^${term}$`) })
    .locator("xpath=following-sibling::*[1]");

const money = (s: string) => Number(s.replace(/[^0-9.\-]/g, ""));

test("Create Invoice", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  const itemsTable = page.getByRole("main").getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Unit Cost" }) });
  const itemRows = itemsTable
    .getByRole("rowgroup")
    .nth(1)
    .getByRole("row")
    .filter({ hasNot: page.getByRole("button", { name: "Add Item" }) });

  await test.step("1. From the dashboard click 'Invoices' in the sidebar", async () => {
    await page.getByRole("navigation").getByRole("link", { name: "Invoices", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Invoices", exact: true })).toBeVisible();
    const table = page.getByRole("main").getByRole("table");
    await expect(table).toBeVisible();
    await expect(table.getByRole("row").nth(1)).toBeVisible();
  });

  await test.step("2. Click 'New Invoice'", async () => {
    await page.getByRole("main").getByRole("link", { name: "New Invoice" }).click();
    await expect(page.getByRole("heading", { name: "New Invoice" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Tabs" }).getByRole("link", { name: "Create" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Client" })).toBeVisible();
  });

  await test.step("3. Click 'company_name' in 'Client' dropdown", async () => {
    await page.getByRole("combobox", { name: "Client" }).click();
    await page.getByRole("option", { name: "company_name", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Client" })).toHaveValue("company_name");
    // The contacts for the client are shown.
    await expect(page.getByRole("main").getByText("Contacts", { exact: true })).toBeVisible();
    const contact = page.getByRole("main").getByRole("checkbox").first();
    await expect(contact).toBeVisible();
    await expect(page.getByRole("main").getByText(/\S+@\S+\.\S+/).first()).toBeVisible();
  });

  await test.step("4. Click '+ Add Item'", async () => {
    await expect(itemRows).toHaveCount(0);
    await page.getByRole("button", { name: "Add Item" }).click();
    await expect(itemRows).toHaveCount(1);
    const quantity = itemRows.first().getByRole("cell").nth(3).getByRole("textbox");
    await expect(quantity).toHaveValue("1");
  });

  await test.step("5. Type '200' in 'Unit Cost'", async () => {
    const unitCost = itemRows.first().getByRole("cell").nth(2).getByRole("textbox");
    await unitCost.click();
    await unitCost.fill("200");
    await unitCost.blur();
    await expect(unitCost).toHaveValue(/^200(\.0+)?$/);
  });

  await test.step("6. Click 'Save'", async () => {
    await page.getByRole("button", { name: "Save", exact: true }).click();
    // The invoice is saved: the app moves to the edit view of the new invoice.
    await expect(page).toHaveURL(/\/invoices\/[^/]+\/edit/);
    await expect(page.getByRole("heading", { name: "Edit Invoice" })).toBeVisible();
    await expect.poll(async () => money(await definitionOf(page, "Subtotal").innerText())).toBe(200);

    // Re-open the saved invoice from the server to make sure the subtotal persisted.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Edit Invoice" })).toBeVisible();
    await expect(itemRows).toHaveCount(1);
    await expect.poll(async () => money(await definitionOf(page, "Subtotal").innerText())).toBe(200);
  });
});
