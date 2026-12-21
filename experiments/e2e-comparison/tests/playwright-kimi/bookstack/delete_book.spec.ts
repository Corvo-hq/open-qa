import { expect, test, type Page } from "@playwright/test";

async function readBookTitles(page: Page): Promise<string[]> {
  const books = page.locator("main .grid-card[data-entity-type='book'] .grid-card-content h2");
  await expect(books.first()).toBeVisible();
  return books.allTextContents();
}

test("Delete Book", async ({ page }) => {
  await page.goto("/");

  let titlesBeforeDeletion: string[] = [];

  await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();

    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();
    titlesBeforeDeletion = (await readBookTitles(page)).map((title) => title.trim());
  });

  await test.step("2. Click on book title 'Book2'", async () => {
    const bookTitle = page
      .locator("main .grid-card[data-entity-type='book']")
      .filter({ has: page.getByRole("heading", { name: "Book2", exact: true }) })
      .getByRole("heading", { name: "Book2", exact: true });
    await bookTitle.click();

    await expect(page.getByRole("heading", { name: "Book2", exact: true })).toBeVisible();
  });

  await test.step("3. Click on 'Delete''", async () => {
    await page.getByRole("link", { name: "Delete", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Delete Book", exact: true })).toBeVisible();
    await expect(page.getByText("Are you sure you want to delete this book?", { exact: true })).toBeVisible();
  });

  await test.step("4. Click on 'Confirm''", async () => {
    await page.getByRole("button", { name: "Confirm", exact: true }).click();

    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();
    const titlesAfterDeletion = (await readBookTitles(page)).map((title) => title.trim());

    expect([...titlesAfterDeletion, "Book2"].sort()).toEqual([...titlesBeforeDeletion].sort());
  });
});
