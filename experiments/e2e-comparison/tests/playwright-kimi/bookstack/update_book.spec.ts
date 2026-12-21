import { expect, test, type Page } from "@playwright/test";

type BookListEntry = {
  title: string;
  description: string;
};

async function readBookList(page: Page): Promise<BookListEntry[]> {
  const books = page.locator("main .grid-card[data-entity-type='book']");
  await expect(books.first()).toBeVisible();

  return books.evaluateAll((rows) =>
    rows.map((row) => ({
      title: row.querySelector(".grid-card-content h2")?.textContent?.trim() ?? "",
      description: row.querySelector(".grid-card-content p")?.textContent?.trim() ?? "",
    })),
  );
}

test("Update Book", async ({ page }) => {
  await page.goto("/");

  let booksBeforeUpdate: BookListEntry[] = [];

  await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();

    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();
    booksBeforeUpdate = await readBookList(page);
  });

  await test.step("2. Click on book title 'Book'", async () => {
    const bookTitle = page
      .locator("main .grid-card[data-entity-type='book']")
      .filter({ has: page.getByRole("heading", { name: "Book", exact: true }) })
      .getByRole("heading", { name: "Book", exact: true });
    await bookTitle.click();

    await expect(page.getByRole("heading", { name: "Book", exact: true })).toBeVisible();
  });

  await test.step("3. Click on 'Edit' link", async () => {
    await page.getByRole("link", { name: "Edit", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Edit Book", exact: true })).toBeVisible();
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Book");
  });

  await test.step("4. Replace Name field with 'Updated Book'", async () => {
    const nameField = page.getByLabel("Name", { exact: true });
    await nameField.fill("Updated Book");

    await expect(nameField).toHaveValue("Updated Book");
  });

  await test.step("5. Replace Description field with 'Updated Book Description'", async () => {
    const descriptionEditor = page.frameLocator("#description_html_ifr").locator("body");
    await descriptionEditor.fill("Updated Book Description");

    await expect(descriptionEditor).toHaveText("Updated Book Description");
  });

  await test.step("6. Scroll the page down", async () => {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));

    await expect(page.getByRole("link", { name: "Cancel", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Book", exact: true })).toBeVisible();
  });

  await test.step("7. Click 'Save Book' button", async () => {
    await page.getByRole("button", { name: "Save Book", exact: true }).click();

    await expect(page).toHaveTitle(/Updated Book/);
  });

  await test.step("8. Click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();

    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();

    const booksAfterUpdate = await readBookList(page);
    const expectedBooks = booksBeforeUpdate.map((book) =>
      book.title === "Book"
        ? { title: "Updated Book", description: "Updated Book Description" }
        : book,
    );
    const byTitleAndDescription = (a: BookListEntry, b: BookListEntry) =>
      `${a.title}\0${a.description}`.localeCompare(`${b.title}\0${b.description}`);

    expect(booksAfterUpdate.sort(byTitleAndDescription)).toEqual(
      expectedBooks.sort(byTitleAndDescription),
    );
  });
});
