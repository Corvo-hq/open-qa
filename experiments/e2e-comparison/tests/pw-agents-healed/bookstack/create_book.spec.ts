// seed: tests/pw-agents/seed.spec.ts
import { test, expect } from '@playwright/test';

test.describe('Create Book', () => {
  test('Create Book', async ({ page }) => {
    // 1. From the dashboard click 'Books' link in navigation
    await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
      await page.goto('/');
      await page.getByRole('link', { name: 'Books', exact: true }).click();
      await expect(
        page.getByRole('main').getByRole('heading', { name: 'Books', exact: true }),
      ).toBeVisible();
    });

    // 2. Click 'Create New Book' link
    await test.step("2. Click 'Create New Book' link", async () => {
      await page.getByRole('link', { name: 'Create New Book' }).click();
      await expect(page.getByRole('button', { name: 'Save Book' })).toBeVisible();
    });

    // 3. Type 'New Book' in the Name field
    await test.step("3. Type 'New Book' in the Name field", async () => {
      const nameField = page.getByRole('textbox', { name: 'Name' });
      await nameField.fill('New Book');
      await expect(nameField).toHaveValue('New Book');
    });

    // 4. Type 'New Book Description' in the Description textarea
    await test.step("4. Type 'New Book Description' in the Description textarea", async () => {
      const descriptionFrame = page.locator('iframe[title="Rich Text Area"]').contentFrame();
      await descriptionFrame.getByLabel('Rich Text Area. Press ALT-0').fill('New Book Description');
      await expect(descriptionFrame.getByText('New Book Description')).toBeVisible();
    });

    // 5. Scroll the page down
    await test.step('5. Scroll the page down', async () => {
      await page.mouse.wheel(0, 600);
      await expect(page.getByRole('link', { name: 'Cancel' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Save Book' })).toBeVisible();
    });

    // 6. Click 'Save Book' button
    await test.step("6. Click 'Save Book' button", async () => {
      await page.getByRole('button', { name: 'Save Book' }).click();
      await expect(page).toHaveTitle(/New Book/);
    });

    // 7. Click 'Books' link in navigation
    await test.step("7. Click 'Books' link in navigation", async () => {
      await page.locator('#header').getByRole('link', { name: 'Books', exact: true }).click();
      const newBook = page.getByRole('main').getByRole('link').filter({
        has: page.getByRole('heading', { name: 'New Book', exact: true }),
      });
      await expect(newBook).toBeVisible();
      await expect(newBook).toContainText('New Book Description');
    });
  });
});
