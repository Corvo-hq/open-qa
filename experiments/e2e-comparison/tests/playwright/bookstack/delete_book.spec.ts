import { expect, test, type Page } from "@playwright/test";

/** The book titles shown on the Books listing, sorted for set comparison. */
async function readTitles(page: Page): Promise<string[]> {
  const titles = await page.getByRole("main").getByRole("heading", { level: 2 }).allInnerTexts();
  return titles.map((t) => t.trim()).sort();
}

test("Delete Book", async ({ page }) => {
  await page.goto("/");
  let before: string[] = [];

  await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Books");
    await expect(page.getByRole("main").getByRole("heading", { level: 2 }).first()).toBeVisible();
    before = await readTitles(page);
  });

  await test.step("2. Click on book title 'Book2'", async () => {
    await page.getByRole("main").getByRole("heading", { level: 2, name: "Book2", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Book2");
  });

  await test.step("3. Click on 'Delete''", async () => {
    await page.getByRole("link", { name: "Delete", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Delete Book");
    await expect(page.getByRole("button", { name: "Confirm" })).toBeVisible();
  });

  await test.step("4. Click on 'Confirm''", async () => {
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Books");
    // before == after + exactly the deleted book (titles only)
    await expect.poll(async () => [...(await readTitles(page)), "Book2"].sort()).toEqual(before);
  });
});
