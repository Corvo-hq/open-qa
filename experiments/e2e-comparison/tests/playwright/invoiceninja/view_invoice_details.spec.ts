import { test, expect, type Locator } from "@playwright/test";

/** "$ 60,000.00" / "60,000" / "1" -> number */
const money = (s: string) => {
  const n = Number(s.replace(/[^0-9.\-]/g, ""));
  if (Number.isNaN(n)) throw new Error(`not a number: ${s}`);
  return n;
};

test("View Invoice Details", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  await test.step("1. From the dashboard click 'Invoices' in the sidebar", async () => {
    await page.getByRole("navigation").getByRole("link", { name: "Invoices", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Invoices", exact: true })).toBeVisible();
    const table = page.getByRole("main").getByRole("table");
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Number" })).toBeVisible();
    await expect(table.getByRole("link", { name: "123456", exact: true })).toBeVisible();
  });

  await test.step("2. Click the invoice number '123456'", async () => {
    await page.getByRole("main").getByRole("table").getByRole("link", { name: "123456", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Edit Invoice" })).toBeVisible();

    const main = page.getByRole("main");
    await expect(main.getByRole("term").filter({ hasText: /^Invoice #$/ }).locator("xpath=following-sibling::*[1]").getByRole("textbox")).toHaveValue("123456");

    const itemsTable = main.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Line Total" }) });
    await expect(itemsTable).toBeVisible();
    const headers = (await itemsTable.getByRole("columnheader").allTextContents()).map((h) => h.trim());
    const costIdx = headers.indexOf("Unit Cost");
    const qtyIdx = headers.indexOf("Quantity");
    const totalIdx = headers.indexOf("Line Total");
    expect(costIdx).toBeGreaterThanOrEqual(0);
    expect(qtyIdx).toBeGreaterThanOrEqual(0);
    expect(totalIdx).toBeGreaterThanOrEqual(0);

    const itemRows: Locator = itemsTable
      .getByRole("rowgroup")
      .nth(1)
      .getByRole("row")
      .filter({ hasNot: page.getByRole("button", { name: "Add Item" }) });
    await expect(itemRows.first()).toBeVisible();

    const subtotal = main.getByRole("term").filter({ hasText: /^Subtotal$/ }).locator("xpath=following-sibling::*[1]");
    await expect(subtotal).toHaveText(/\d/);

    // The invoiced products calculation is consistent with subtotal:
    // each line total = unit cost x quantity, and sum of line totals = subtotal.
    await expect(async () => {
      const n = await itemRows.count();
      expect(n).toBeGreaterThan(0);
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const cells = itemRows.nth(i).getByRole("cell");
        const cost = money(await cells.nth(costIdx).getByRole("textbox").inputValue());
        const qty = money(await cells.nth(qtyIdx).getByRole("textbox").inputValue());
        const lineTotal = money(await cells.nth(totalIdx).innerText());
        expect(lineTotal, `row ${i + 1}: ${cost} x ${qty}`).toBeCloseTo(cost * qty, 2);
        sum += lineTotal;
      }
      expect(money(await subtotal.innerText()), "sum of line totals vs subtotal").toBeCloseTo(sum, 2);
    }).toPass({ timeout: 10_000 });
  });
});
