import { expect, test, type Locator } from "@playwright/test";

type Item = { type: string; name: string };

const sortItems = (items: Item[]) => items.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));

/** Chapter/page entries in an entity list as {type, name}. */
async function readItems(entries: Locator): Promise<Item[]> {
  const items: Item[] = [];
  for (const entry of await entries.all()) {
    items.push({
      type: (await entry.getAttribute("data-entity-type")) ?? "",
      name: (await entry.getByRole("heading", { level: 4 }).innerText()).trim(),
    });
  }
  return sortItems(items);
}

test("Search", async ({ page }) => {
  await page.goto("/");
  let fromSearch: Item[] = [];

  await test.step("1. Click on search icon button", async () => {
    await page.getByRole("banner").getByRole("button", { name: "Search" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Search Results");
    await expect(page.getByRole("button", { name: "Update Search" })).toBeVisible();
    // Record the chapters and pages the search results place in 'Book2'.
    const results = page.locator(".entity-list-item").filter({ has: page.locator(".text-book", { hasText: /^\s*Book2\s*$/ }) });
    await expect(results.first()).toBeVisible();
    fromSearch = (await readItems(results)).filter((i) => i.type === "chapter" || i.type === "page");
    expect(fromSearch.length).toBeGreaterThan(0);
  });

  await test.step("2. Click on 'Books' link in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Books");
  });

  await test.step("3. Click on book title 'Book2'", async () => {
    await page.getByRole("main").getByRole("heading", { level: 2, name: "Book2", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Book2");
    const contents = page.getByRole("main").locator(".book-contents .entity-list-item");
    await expect.poll(() => readItems(contents)).toEqual(fromSearch);
  });
});
