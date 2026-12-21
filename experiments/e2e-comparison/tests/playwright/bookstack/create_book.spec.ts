// L0 (pilot): written from the requirement text of bookstack/create_book.
import { expect, test } from "@playwright/test";

test("Create Book", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Books", exact: true })).toBeVisible();

  await page.getByRole("link", { name: "Create New Book" }).click();
  await expect(page.getByRole("button", { name: "Save Book" })).toBeVisible();

  await page.getByRole("textbox", { name: "Name" }).fill("New Book");
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("New Book");
  const editor = page.frameLocator('iframe[title="Rich Text Area"]').locator("body");
  await editor.click();
  await editor.pressSequentially("New Book Description");
  await expect(editor).toContainText("New Book Description");

  await page.getByRole("button", { name: "Save Book" }).click();
  await expect(page.getByRole("heading", { name: "New Book", level: 1 })).toBeVisible();

  await page.getByRole("banner").getByRole("link", { name: "Books", exact: true }).click();
  const listed = page.getByRole("main").getByRole("link", { name: /New Book/ }).first();
  await expect(listed).toBeVisible();
  await expect(listed).toContainText("New Book Description");
});
