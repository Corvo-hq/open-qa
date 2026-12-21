import { expect, test } from "@playwright/test";

const currencyAmount = (value: string) =>
  Number(value.replace(/[^0-9.\-]/g, ""));

test("Create Invoice", async ({ page }) => {
  await page.goto("/");

  await test.step("1. From the dashboard click 'Invoices' in the sidebar", async () => {
    await page.getByRole("link", { name: "Invoices", exact: true }).click();

    await expect(
      page.getByRole("heading", { name: "Invoices", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("table")).toBeVisible();
  });

  await test.step("2. Click 'New Invoice'", async () => {
    await page.getByRole("link", { name: "New Invoice", exact: true }).click();

    await expect(
      page.getByRole("heading", { name: "New Invoice", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Create", exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Client", exact: true })).toBeVisible();
  });

  await test.step("3. Click 'company_name' in 'Client' dropdown", async () => {
    const client = page.getByRole("combobox", { name: "Client", exact: true });
    await client.click();
    await page.getByRole("option", { name: "company_name", exact: true }).click();

    await expect(client).toHaveValue("company_name");
    await expect(page.getByText("Contacts", { exact: true })).toBeVisible();
    await expect(page.getByRole("checkbox").first()).toBeChecked();
  });

  const itemRows = page
    .getByRole("table")
    .locator("tbody tr")
    .filter({ has: page.locator('input[inputmode="numeric"]') });
  const itemRow = itemRows.first();
  const unitCost = itemRow.locator("td").nth(2).locator("input");
  const quantity = itemRow.locator("td").nth(3).locator("input");

  await test.step("4. Click '+ Add Item'", async () => {
    await page.getByRole("button", { name: "Add Item", exact: true }).click();

    await expect(itemRows).toHaveCount(1);
    await expect(itemRow).toBeVisible();
    await expect(quantity).toHaveValue("1");
  });

  await test.step("5. Type '200' in 'Unit Cost'", async () => {
    await unitCost.fill("200");

    await expect(unitCost).toHaveValue("200");
  });

  await test.step("6. Click 'Save'", async () => {
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page.getByText("Draft", { exact: true }).first()).toBeVisible();
    const subtotal = page
      .getByText("Subtotal", { exact: true })
      .locator("xpath=ancestor::dt[1]")
      .locator("..")
      .locator("dd");
    await expect(subtotal).toBeVisible();
    await expect.poll(async () => currencyAmount(await subtotal.innerText())).toBe(200);
    await expect(itemRow.locator("td").nth(4)).toHaveText(/\$\s*200\.00/);
  });
});
