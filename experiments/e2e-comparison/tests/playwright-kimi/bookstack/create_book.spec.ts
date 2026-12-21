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

test("Create Book", async ({ page }) => {
  await page.goto("/");

  let booksBeforeCreation: BookListEntry[] = [];

  await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();

    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Create New Book", exact: true })).toBeVisible();
    booksBeforeCreation = await readBookList(page);
  });

  await test.step("2. Click 'Create New Book' link", async () => {
    await page.getByRole("link", { name: "Create New Book", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Create New Book", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Book", exact: true })).toBeVisible();
  });

  await test.step("3. Type 'New Book' in the Name field", async () => {
    const nameField = page.getByLabel("Name", { exact: true });
    await nameField.fill("New Book");

    await expect(nameField).toHaveValue("New Book");
  });

  await test.step("4. Type 'New Book Description' in the Description textarea", async () => {
    const descriptionEditor = page.frameLocator("#description_html_ifr").locator("body");
    await descriptionEditor.fill("New Book Description");

    await expect(descriptionEditor).toHaveText("New Book Description");
  });

  await test.step("5. Scroll the page down", async () => {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));

    await expect(page.getByRole("link", { name: "Cancel", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Book", exact: true })).toBeVisible();
  });

  await test.step("6. Click 'Save Book' button", async () => {
    await page.getByRole("button", { name: "Save Book", exact: true }).click();

    await expect(page).toHaveTitle(/New Book/);
  });

  await test.step("7. Click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();

    await expect(page).toHaveURL(/\/books$/);
    await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();

    const booksAfterCreation = await readBookList(page);
    const expectedBooks = [
      ...booksBeforeCreation,
      { title: "New Book", description: "New Book Description" },
    ];
    const byTitleAndDescription = (a: BookListEntry, b: BookListEntry) =>
      `${a.title}\0${a.description}`.localeCompare(`${b.title}\0${b.description}`);

    expect(booksAfterCreation.sort(byTitleAndDescription)).toEqual(
      expectedBooks.sort(byTitleAndDescription),
    );
  });
});
