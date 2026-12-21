import { test, expect } from '@playwright/test';

test.describe('View Products', () => {
  test('View Products', async ({ page }) => {
    await page.goto('/');

    await test.step("1. Click 'Products' in the sidebar", async () => {
      // 1. Click 'Products' in the sidebar
      await page.getByRole('link', { name: 'Products' }).click();

      // Expect: A table of products with 10 rows and pagination at the bottom is shown
      const table = page.getByRole('table');
      await expect(table).toBeVisible();
      await expect(table.locator('tbody tr')).toHaveCount(10);
      await expect(page.getByText('Page 1 of 2.')).toBeVisible();
    });
  });
});
