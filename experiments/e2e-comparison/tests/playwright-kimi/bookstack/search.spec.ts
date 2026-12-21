import { expect, test } from "@playwright/test";

type BookContentEntry = {
  type: string;
  title: string;
  description: string;
};

test("Search", async ({ page }) => {
  await page.goto("/");

  let book2SearchResults: BookContentEntry[] = [];

  await test.step("1. Click on search icon button", async () => {
    await page.getByRole("banner").getByRole("button", { name: "Search", exact: true }).click();

    await expect(page).toHaveURL(/\/search\?/);
    await expect(page.getByRole("heading", { name: "Search Results", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Update Search", exact: true })).toBeVisible();

    const chapterAndPageResults = page.locator(
      ".entity-list .entity-list-item.chapter, .entity-list .entity-list-item.page",
    );
    await expect(chapterAndPageResults.first()).toBeVisible();
    book2SearchResults = await chapterAndPageResults.evaluateAll((rows) =>
      rows
        .filter(
          (row) =>
            row.querySelector(".entity-item-snippet .text-book")?.textContent?.trim() === "Book2",
        )
        .map((row) => ({
          type: row.getAttribute("data-entity-type") ?? "",
          title: row.querySelector(".entity-list-item-name")?.textContent?.trim() ?? "",
          description: row.querySelector(".entity-item-snippet p")?.textContent?.trim() ?? "",
        })),
    );
    expect(book2SearchResults.length).toBeGreaterThan(0);
  });

  await test.step("2. Click on 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();

    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();
  });

  await test.step("3. Click on book title 'Book2'", async () => {
    const bookTitle = page
      .locator("main .grid-card[data-entity-type='book']")
      .filter({ has: page.getByRole("heading", { name: "Book2", exact: true }) })
      .getByRole("heading", { name: "Book2", exact: true });
    await bookTitle.click();

    await expect(page.getByRole("heading", { name: "Book2", exact: true })).toBeVisible();
    const book2ContentRows = page.locator(
      "main .entity-list-item.chapter, main .entity-list-item.page",
    );
    await expect(book2ContentRows.first()).toBeVisible();
    const book2Content = await book2ContentRows.evaluateAll((rows) =>
      rows.map((row) => ({
        type: row.getAttribute("data-entity-type") ?? "",
        title: row.querySelector(".entity-list-item-name")?.textContent?.trim() ?? "",
        description: row.querySelector(".entity-item-snippet p")?.textContent?.trim() ?? "",
      })),
    );

    const byTypeAndTitle = (a: BookContentEntry, b: BookContentEntry) =>
      `${a.type}\0${a.title}\0${a.description}`.localeCompare(
        `${b.type}\0${b.title}\0${b.description}`,
      );
    expect(book2Content.sort(byTypeAndTitle)).toEqual(book2SearchResults.sort(byTypeAndTitle));
  });
});
