import { expect, test, type Page } from "@playwright/test";

type Rule = { name: string; operations: string };

const byName = (a: Rule, b: Rule) => a.name.localeCompare(b.name) || a.operations.localeCompare(b.operations);

/** The rows of the 'Sort Rules' list on the Sorting settings page. */
async function readRules(page: Page): Promise<Rule[]> {
  const rules: Rule[] = [];
  for (const row of await page.locator(".item-list-row").all()) {
    rules.push({
      name: (await row.getByRole("link").innerText()).trim(),
      operations: (await row.locator(".text-muted").innerText()).trim(),
    });
  }
  return rules.sort(byName);
}

test("Create Sort Rule", async ({ page }) => {
  await page.goto("/");
  const sidebar = page.getByRole("navigation").filter({ has: page.getByRole("link", { name: "Features & Security" }) });
  const configured = page.getByRole("list", { name: "Configured Operations" });
  const available = page.getByRole("list", { name: "Available Operations" });
  const op = "Name - Alphabetical (Asc)";
  let before: Rule[] = [];

  await test.step("1. From the dashboard click 'Settings' in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Settings", exact: true }).click();
    await expect(sidebar.getByRole("link", { name: "Features & Security" })).toHaveClass(/\bactive\b/);
  });

  await test.step("2. Click on 'Sorting' in sidebar", async () => {
    await sidebar.getByRole("link", { name: "Sorting" }).click();
    await expect(sidebar.getByRole("link", { name: "Sorting" })).toHaveClass(/\bactive\b/);
    await expect(sidebar.getByRole("link", { name: "Features & Security" })).not.toHaveClass(/\bactive\b/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sorting");
    await expect(page.getByRole("link", { name: "Create Sort Rule" })).toBeVisible();
    before = await readRules(page);
  });

  await test.step("3. Click on 'Create Sort Rule' button", async () => {
    await page.getByRole("link", { name: "Create Sort Rule" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Create Sort Rule");
  });

  await test.step("4. Type 'New Sort Rule' in sort rule name input field", async () => {
    await page.getByRole("textbox", { name: "Name" }).pressSequentially("New Sort Rule");
    await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("New Sort Rule");
  });

  await test.step("5. Scroll the page down", async () => {
    await page.mouse.move(10, 10);
    await page.mouse.wheel(0, 2000);
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeInViewport();
  });

  await test.step("6. Click on the plus button for 'Name - Alphabetical (Asc)'", async () => {
    await available.getByRole("listitem").filter({ hasText: op }).getByRole("button", { name: "Add" }).click();
    await expect(configured.getByRole("listitem").filter({ hasText: op })).toHaveCount(1);
    await expect(available.getByRole("listitem").filter({ hasText: op })).toHaveCount(0);
  });

  await test.step("7. Click 'Save'", async () => {
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sorting");
    const expected = [...before, { name: "New Sort Rule", operations: op }].sort(byName);
    await expect.poll(() => readRules(page)).toEqual(expected);
  });
});
