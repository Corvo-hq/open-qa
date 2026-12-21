// seed: tests/pw-agents/seed.spec.ts
import { test, expect } from '@playwright/test';

test.describe('Settings', () => {
  test('Settings', async ({ page }) => {
    await page.goto('/');

    // 1. From the dashboard click 'Settings' in navigation
    await test.step("1. From the dashboard click 'Settings' in navigation", async () => {
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Save Settings', exact: true })).toBeVisible();
    });

    // 2. Click on 'Customization' in sidebar
    await test.step("2. Click on 'Customization' in sidebar", async () => {
      await page.getByRole('link', { name: 'Customization', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Customization', exact: true, level: 1 })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Save Settings', exact: true })).toBeVisible();
    });

    // 3. Click on 'Registration' in sidebar
    await test.step("3. Click on 'Registration' in sidebar", async () => {
      await page.getByRole('link', { name: 'Registration', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Registration', exact: true, level: 1 })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Save Settings', exact: true })).toBeVisible();
    });

    // 4. Click on 'Sorting' in sidebar
    await test.step("4. Click on 'Sorting' in sidebar", async () => {
      await page.getByRole('link', { name: 'Sorting', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Sorting', exact: true, level: 1 })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Create Sort Rule', exact: true })).toBeVisible();
    });
  });
});
