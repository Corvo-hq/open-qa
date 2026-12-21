import { expect, test, type Page } from "@playwright/test";

type BookCard = { title: string; description: string };

const byTitle = (a: BookCard, b: BookCard) => a.title.localeCompare(b.title) || a.description.localeCompare(b.description);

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
  return books.sort(byTitle);
}

test("Update Book", async ({ page }) => {
  await page.goto("/");
  const editor = page.frameLocator('iframe[title="Rich Text Area"]').locator("body");
  const name = page.getByRole("textbox", { name: "Name" });
  let before: BookCard[] = [];

  await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Books");
    await expect(page.getByRole("main").getByRole("heading", { level: 2 }).first()).toBeVisible();
    before = await readBooks(page);
  });

  await test.step("2. Click on book title 'Book'", async () => {
    await page.getByRole("main").getByRole("heading", { level: 2, name: "Book", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Book");
  });

  await test.step("3. Click on 'Edit' link", async () => {
    await page.getByRole("link", { name: "Edit", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Edit Book");
    await expect(name).toHaveValue("Book");
  });

  await test.step("4. Replace Name field with 'Updated Book'", async () => {
    await name.fill("Updated Book");
    await expect(name).toHaveValue("Updated Book");
  });

  await test.step("5. Replace Description field with 'Updated Book Description'", async () => {
    await editor.click();
    await editor.press("ControlOrMeta+a");
    await editor.press("Delete");
    await editor.pressSequentially("Updated Book Description");
    await expect(editor).toHaveText("Updated Book Description");
  });

  await test.step("6. Scroll the page down", async () => {
    await page.mouse.move(10, 10);
    await page.mouse.wheel(0, 2000);
    await expect(page.getByRole("main").getByRole("link", { name: "Cancel" })).toBeInViewport();
    await expect(page.getByRole("button", { name: "Save Book" })).toBeInViewport();
  });

  await test.step("7. Click 'Save Book' button", async () => {
    await page.getByRole("button", { name: "Save Book" }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toContainText("Updated Book");
  });

  await test.step("8. Click 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Books");
    // The edited book ('Book') is replaced by its new title and description; every other book is unchanged.
    const edited = before.filter((b) => b.title === "Book");
    expect(edited).toHaveLength(1);
    const expected = [
      ...before.filter((b) => b.title !== "Book"),
      { title: "Updated Book", description: "Updated Book Description" },
    ].sort(byTitle);
    await expect.poll(() => readBooks(page)).toEqual(expected);
  });
});
