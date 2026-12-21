// seed: tests/pw-agents/seed.spec.ts
import { test, expect } from '@playwright/test';

test.describe('Search', () => {
  test('Search', async ({ page }) => {
    await page.goto('/');

    // 1. Click on search icon button
    await test.step('1. Click on search icon button', async () => {
      await page.getByRole('button', { name: 'Search' }).click();
      await expect(page.getByRole('button', { name: 'Update Search' })).toBeVisible();
    });

    // 2. Click on 'Books' link in navigation
    await test.step("2. Click on 'Books' link in navigation", async () => {
      await page.getByRole('link', { name: 'Books', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Popular Books' })).toBeVisible();
    });

    // 3. Click on book title 'Book2'
    await test.step("3. Click on book title 'Book2'", async () => {
      await page.getByRole('main').getByRole('heading', { name: 'Book2', exact: true }).click();
      await expect(page.getByRole('main').getByRole('heading', { level: 4 })).toHaveText([
        'Chapter 1',
        'Chapter 2',
        'Page 1',
      ]);
    });
  });
});
