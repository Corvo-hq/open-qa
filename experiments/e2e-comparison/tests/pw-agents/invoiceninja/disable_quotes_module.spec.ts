// seed: tests/pw-agents/seed.spec.ts
import { test, expect } from '@playwright/test';

test.describe('Disable Quotes Module', () => {
  test('Disable Quotes Module', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();

    // 1. From the dashboard click the company logo on the top left
    await test.step('1. From the dashboard click the company logo on the top left', async () => {
      await page.getByRole('button', { name: 'Company logo Untitled Company' }).click();
      await expect(page.getByRole('menuitem', { name: 'Account Management', exact: true })).toBeVisible();
    });

    // 2. Click on 'Account Management' option
    await test.step("2. Click on 'Account Management' option", async () => {
      await page.getByRole('menuitem', { name: 'Account Management', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Account Management', exact: true })).toBeVisible();
    });

    // 3. Click on 'Enabled Modules' tab
    await test.step("3. Click on 'Enabled Modules' tab", async () => {
      await page.getByRole('link', { name: 'Enabled Modules', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Enabled Modules', exact: true })).toBeVisible();
      await expect(page.getByRole('switch').first()).toBeVisible();
    });

    // 4. Click on the third toggle button ('Quotes') in 'Enabled Modules'
    await test.step("4. Click on the third toggle button ('Quotes') in 'Enabled Modules'", async () => {
      const quotesToggle = page.getByRole('switch').nth(2);
      await quotesToggle.click();
      await expect(quotesToggle).not.toBeChecked();
    });

    // 5. Click on 'Save' button
    await test.step("5. Click on 'Save' button", async () => {
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      const sidebar = page.getByRole('navigation').filter({
        has: page.getByRole('link', { name: 'Dashboard', exact: true }),
      });
      await expect(sidebar.getByRole('link', { name: 'Quotes', exact: true })).not.toBeVisible();
    });

    // 6. Click on 'Dashboard' in the sidebar
    await test.step("6. Click on 'Dashboard' in the sidebar", async () => {
      const sidebar = page.getByRole('navigation').filter({
        has: page.getByRole('link', { name: 'Dashboard', exact: true }),
      });
      await sidebar.getByRole('link', { name: 'Dashboard', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Upcoming Quotes', exact: true })).not.toBeVisible();
      await expect(page.getByRole('heading', { name: 'Expired Quotes', exact: true })).not.toBeVisible();
    });
  });
});
