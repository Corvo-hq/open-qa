import { expect, test, type Page } from "@playwright/test";

// seed: tests/pw-agents/seed.spec.ts

async function readBookTitles(page: Page): Promise<string[]> {
  const titles = await page
    .getByRole("main")
    .getByRole("heading", { level: 2 })
    .allInnerTexts();
  return titles.map((title) => title.trim()).sort();
}

test.describe("Delete Book", () => {
  test("Delete Book", async ({ page }) => {
    await page.goto("/");
    let booksBeforeDeletion: string[] = [];

    // 1. From the dashboard click 'Books' link in navigation
    await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
      await page
        .getByRole("banner")
        .getByRole("link", { name: "Books", exact: true })
        .click();
      await expect(
        page.getByRole("main").getByRole("heading", { level: 1 }),
      ).toHaveText("Books");
      booksBeforeDeletion = await readBookTitles(page);
    });

    // 2. Click on book title 'Book2'
    await test.step("2. Click on book title 'Book2'", async () => {
      await page
        .getByRole("main")
        .getByRole("heading", { level: 2, name: "Book2", exact: true })
        .click();
      await expect(
        page.getByRole("main").getByRole("heading", { level: 1 }),
      ).toHaveText("Book2");
    });

    // 3. Click on 'Delete'
    await test.step("3. Click on 'Delete'", async () => {
      await page.getByRole("link", { name: "Delete", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        "Delete Book",
      );
      await expect(
        page.getByRole("button", { name: "Confirm", exact: true }),
      ).toBeVisible();
    });

    // 4. Click on 'Confirm'
    await test.step("4. Click on 'Confirm'", async () => {
      await page
        .getByRole("button", { name: "Confirm", exact: true })
        .click();
      await expect(
        page.getByRole("main").getByRole("heading", { level: 1 }),
      ).toHaveText("Books");
      await expect
        .poll(async () =>
          [...(await readBookTitles(page)), "Book2"].sort(),
        )
        .toEqual(booksBeforeDeletion);
    });
  });
});
