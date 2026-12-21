import { expect, test } from "@playwright/test";

test("View Products", async ({ page }) => {
  await page.goto("/");

  await test.step("1. Click 'Products' in the sidebar", async () => {
    await page.getByRole("link", { name: "Products", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Products", exact: true })).toBeVisible();
    const table = page.getByRole("table");
    await expect(table).toBeVisible();
    const productRows = table.locator("tbody tr");
    await expect(productRows).toHaveCount(10);
    await expect(productRows.first()).toBeVisible();
    await expect(productRows.last()).toBeVisible();

    const pagination = page.getByText(/Page 1 of \d+\./);
    await expect(pagination).toBeVisible();
    await expect(page.getByText(/Total results: \d+/)).toBeVisible();

    const tableBox = await table.boundingBox();
    const paginationBox = await pagination.boundingBox();
    expect(tableBox).not.toBeNull();
    expect(paginationBox).not.toBeNull();
    expect(paginationBox!.y).toBeGreaterThanOrEqual(tableBox!.y + tableBox!.height);
  });
});
