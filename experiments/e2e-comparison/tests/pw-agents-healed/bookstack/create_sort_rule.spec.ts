// seed: tests/pw-agents/seed.spec.ts
import { test, expect } from '@playwright/test';

test.describe('Create Sort Rule', () => {
  test('Create Sort Rule', async ({ page }) => {
    await page.goto('/');

    const sortRuleNames = page.locator('.item-list .item-list-row a');
    let sortRulesBeforeCreation: string[] = [];

    // 1. From the dashboard click 'Settings' in navigation
    await test.step("1. From the dashboard click 'Settings' in navigation", async () => {
      await page.getByRole('banner').getByRole('link', { name: 'Settings', exact: true }).click();
      const featuresAndSecurity = page.getByRole('link', { name: 'Features & Security', exact: true });
      await expect(featuresAndSecurity).toHaveClass(/(^|\s)active(\s|$)/);
    });

    // 2. Click on 'Sorting' in sidebar
    await test.step("2. Click on 'Sorting' in sidebar", async () => {
      const sortingLink = page.getByRole('link', { name: 'Sorting', exact: true });
      await sortingLink.click();
      await expect(sortingLink).toHaveClass(/(^|\s)active(\s|$)/);
      await expect(page.getByRole('heading', { name: 'Sorting', exact: true, level: 1 })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Create Sort Rule', exact: true })).toBeVisible();
      sortRulesBeforeCreation = (await sortRuleNames.allTextContents()).map((name) => name.trim());
    });

    // 3. Click on 'Create Sort Rule' button
    await test.step("3. Click on 'Create Sort Rule' button", async () => {
      await page.getByRole('link', { name: 'Create Sort Rule', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Create Sort Rule', exact: true, level: 1 })).toBeVisible();
    });

    // 4. Type 'New Sort Rule' in sort rule name input field
    await test.step("4. Type 'New Sort Rule' in sort rule name input field", async () => {
      const nameInput = page.getByRole('textbox', { name: 'Name', exact: true });
      await nameInput.fill('New Sort Rule');
      await expect(nameInput).toHaveValue('New Sort Rule');
    });

    // 5. Scroll the page down
    await test.step('5. Scroll the page down', async () => {
      await page.mouse.wheel(0, 600);
      await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
    });

    // 6. Click on the plus button for 'Name - Alphabetical (Asc)'
    await test.step("6. Click on the plus button for 'Name - Alphabetical (Asc)'", async () => {
      const availableOperations = page.getByRole('list', { name: 'Available Operations', exact: true });
      const configuredOperations = page.getByRole('list', { name: 'Configured Operations', exact: true });
      const operation = availableOperations.getByRole('listitem').filter({ hasText: 'Name - Alphabetical (Asc)' });
      await operation.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(configuredOperations).toContainText('Name - Alphabetical (Asc)');
      await expect(operation).toHaveCount(0);
    });

    // 7. Click 'Save'
    await test.step("7. Click 'Save'", async () => {
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page).toHaveURL(/\/settings\/sorting$/);
      await expect(sortRuleNames.filter({ hasText: /^New Sort Rule$/ }).last()).toBeVisible();
      await expect.poll(async () =>
        (await sortRuleNames.allTextContents()).map((name) => name.trim()).sort(),
      ).toEqual([...sortRulesBeforeCreation, 'New Sort Rule'].sort());
    });
  });
});
