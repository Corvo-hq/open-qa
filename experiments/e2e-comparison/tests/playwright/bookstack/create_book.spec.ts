import { expect, test, type Page } from "@playwright/test";

type BookCard = { title: string; description: string };

/** The books shown on the Books listing (title + description), sorted for set comparison. */
async function readBooks(page: Page): Promise<BookCard[]> {
  const cards = page.getByRole("main").getByRole("link").filter({ has: page.getByRole("heading", { level: 2 }) });
  const books: BookCard[] = [];
  for (const card of await cards.all()) {
    books.push({
      title: (await card.getByRole("heading", { level: 2 }).innerText()).trim(),
      description: (await card.getByRole("paragraph").first().innerText()).trim(),
    });
  }
  return books.sort((a, b) => a.title.localeCompare(b.title) || a.description.localeCompare(b.description));
}

test("Create Book", async ({ page }) => {
  await page.goto("/");
  const editor = page.frameLocator('iframe[title="Rich Text Area"]').locator("body");
  let before: BookCard[] = [];

  await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Books");
    await expect(page.getByRole("main").getByRole("heading", { level: 2 }).first()).toBeVisible();
    before = await readBooks(page);
  });

  await test.step("2. Click 'Create New Book' link", async () => {
    await page.getByRole("link", { name: "Create New Book" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create New Book");
    await expect(page.getByRole("button", { name: "Save Book" })).toBeVisible();
  });

  await test.step("3. Type 'New Book' in the Name field", async () => {
    await page.getByRole("textbox", { name: "Name" }).pressSequentially("New Book");
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("New Book");
  });

  await test.step("4. Type 'New Book Description' in the Description textarea", async () => {
    await editor.click();
    await editor.pressSequentially("New Book Description");
    await expect(editor).toHaveText("New Book Description");
  });

  await test.step("5. Scroll the page down", async () => {
    await page.mouse.move(10, 10);
    await page.mouse.wheel(0, 2000);
    await expect(page.getByRole("main").getByRole("link", { name: "Cancel" })).toBeInViewport();
    await expect(page.getByRole("button", { name: "Save Book" })).toBeInViewport();
  });

  await test.step("6. Click 'Save Book' button", async () => {
    await page.getByRole("button", { name: "Save Book" }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toContainText("New Book");
  });

  await test.step("7. Click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Books");
    const expected = [...before, { title: "New Book", description: "New Book Description" }].sort(
      (a, b) => a.title.localeCompare(b.title) || a.description.localeCompare(b.description),
    );
    await expect.poll(() => readBooks(page)).toEqual(expected);
  });
});
