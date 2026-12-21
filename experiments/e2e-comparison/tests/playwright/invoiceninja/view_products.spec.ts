import { test, expect } from "@playwright/test";

test("View Products", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

  await test.step("1. Click 'Products' in the sidebar", async () => {
    await page.getByRole("navigation").getByRole("link", { name: "Products", exact: true }).click();

    // A table of products ...
    await expect(page).toHaveURL(/\/products(\?|$)/);
    const table = page.getByRole("main").getByRole("table");
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader", { name: "Product" })).toBeVisible();

    // ... with 10 rows ...
    const bodyRows = table.getByRole("rowgroup").nth(1).getByRole("row");
    await expect(bodyRows).toHaveCount(10);
    for (const row of await bodyRows.all()) {
      await expect(row.getByRole("link").first()).toBeVisible();
    }

    // ... and pagination at the bottom.
    const pageInfo = page.getByText(/Page \d+ of \d+/);
    await expect(pageInfo).toBeVisible();
    const rowsPerPage = page.getByRole("main").getByRole("combobox").filter({ has: page.getByRole("option", { name: "10" }) });
    await expect(rowsPerPage).toHaveValue("10");
    const pager = page.getByRole("main").getByRole("navigation").filter({ has: page.getByRole("button", { name: "Columns" }) });
    await expect(pager).toBeVisible();
    expect(await pager.getByRole("button").count()).toBeGreaterThan(1);

    const tableBox = await table.boundingBox();
    const pagerBox = await pageInfo.boundingBox();
    expect(tableBox && pagerBox).toBeTruthy();
    expect(pagerBox!.y).toBeGreaterThanOrEqual(tableBox!.y + tableBox!.height - 1);
  });
});
