// L0 (pilot): written from the requirement text of bookstack/favourite_book.
import { expect, test, type Page } from "@playwright/test";

async function openFavourites(page: Page) {
  await page.getByRole("banner").getByRole("link", { name: "Shelves", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Shelves", exact: true })).toBeVisible();
  await page.locator("header .user-name").click();
  await page.getByRole("link", { name: "My Favourites" }).click();
  await expect(page.getByRole("heading", { name: "My Favourites" })).toBeVisible();
  return (await page.locator("main .entity-list-item-name").allInnerTexts()).map((t) => t.trim());
}

test("Favourite Book", async ({ page }) => {
  await page.goto("/");
  const before = await openFavourites(page);

  await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: /Book2/ }).first().click();
  await expect(page.getByRole("heading", { name: "Book2", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Favourite", exact: true }).click();
  await expect(page.getByRole("button", { name: "Unfavourite" })).toBeVisible();

  const after = await openFavourites(page);
  expect(after.sort()).toEqual([...before, "Book2"].sort());
});
