import { expect, test, type Page } from "@playwright/test";

type SortRuleEntry = {
  name: string;
  operations: string;
};

function sortRuleRows(page: Page) {
  return page
    .locator(".card")
    .filter({ has: page.getByRole("heading", { name: "Sort Rules", exact: true }) })
    .locator(".item-list-row");
}

async function readSortRules(page: Page): Promise<SortRuleEntry[]> {
  const rows = sortRuleRows(page);
  await expect(rows.first()).toBeVisible();

  return rows.evaluateAll((items) =>
    items.map((item) => ({
      name: item.querySelector("a")?.textContent?.trim() ?? "",
      operations: item.querySelector(".text-muted")?.textContent?.trim() ?? "",
    })),
  );
}

test("Create Sort Rule", async ({ page }) => {
  await page.goto("/");

  let sortRulesBeforeCreation: SortRuleEntry[] = [];

  await test.step("1. From the dashboard click 'Settings' in navigation", async () => {
    await page.getByRole("banner").getByRole("link", { name: "Settings", exact: true }).click();

    await expect(page.getByRole("link", { name: "Features & Security", exact: true })).toHaveClass(
      /\bactive\b/,
    );
  });

  await test.step("2. Click on 'Sorting' in sidebar", async () => {
    await page.getByRole("link", { name: "Sorting", exact: true }).click();

    await expect(page.getByRole("link", { name: "Sorting", exact: true })).toHaveClass(/\bactive\b/);
    await expect(page.getByRole("heading", { name: "Sorting", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Create Sort Rule", exact: true })).toBeVisible();
    sortRulesBeforeCreation = await readSortRules(page);
  });

  await test.step("3. Click on 'Create Sort Rule' button", async () => {
    await page.getByRole("link", { name: "Create Sort Rule", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Create Sort Rule", exact: true })).toBeVisible();
  });

  await test.step("4. Type 'New Sort Rule' in sort rule name input field", async () => {
    const nameField = page.getByLabel("Name", { exact: true });
    await nameField.fill("New Sort Rule");

    await expect(nameField).toHaveValue("New Sort Rule");
  });

  await test.step("5. Scroll the page down", async () => {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));

    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
  });

  await test.step("6. Click on the plus button for 'Name - Alphabetical (Asc)'", async () => {
    const availableOperation = page
      .getByRole("list", { name: "Available Operations" })
      .getByRole("listitem")
      .filter({ has: page.getByText("Name - Alphabetical (Asc)", { exact: true }) });
    await availableOperation.getByRole("button", { name: "Add", exact: true }).click();

    const configuredOperations = page.getByRole("list", { name: "Configured Operations" });
    await expect(
      configuredOperations
        .getByRole("listitem")
        .filter({ has: page.getByText("Name - Alphabetical (Asc)", { exact: true }) }),
    ).toBeVisible();
    await expect(availableOperation).toHaveCount(0);
  });

  await test.step("7. Click 'Save'", async () => {
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await expect(page).toHaveURL(/\/settings\/sorting$/);
    await expect(page.getByRole("heading", { name: "Sorting", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "New Sort Rule", exact: true })).toBeVisible();

    const sortRulesAfterCreation = await readSortRules(page);
    const expectedRules = [
      ...sortRulesBeforeCreation,
      { name: "New Sort Rule", operations: "Name - Alphabetical (Asc)" },
    ];
    const byNameAndOperations = (a: SortRuleEntry, b: SortRuleEntry) =>
      `${a.name}\0${a.operations}`.localeCompare(`${b.name}\0${b.operations}`);

    expect(sortRulesAfterCreation.sort(byNameAndOperations)).toEqual(
      expectedRules.sort(byNameAndOperations),
    );
  });
});
