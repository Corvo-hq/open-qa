// seed: tests/pw-agents/seed.spec.ts
import { test, expect } from '@playwright/test';

test.describe('Stop Recurring Invoice', () => {
  test('Stop Recurring Invoice', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();

    const table = page.getByRole('main').getByRole('table');
    const invoiceRow = table.getByRole('row').filter({
      has: page.getByRole('link', { name: '123456', exact: true }),
    });
    const bulkActions = page.getByRole('main').getByRole('button', { name: 'Actions', exact: true }).first();
    const stopButton = page.getByRole('button', { name: 'Stop', exact: true });

    // 1. From the dashboard click 'Recurring Invoices' in the sidebar
    await test.step("1. From the dashboard click 'Recurring Invoices' in the sidebar", async () => {
      await page.getByRole('navigation').getByRole('link', { name: 'Recurring Invoices', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Recurring Invoices', exact: true })).toBeVisible();
      await expect(table).toBeVisible();
      await expect(invoiceRow).toHaveCount(1);
      await expect(invoiceRow.getByRole('link', { name: '123456', exact: true })).toBeVisible();
    });

    // 2. Check the checkbox of recurring invoice number '123456' in the table
    await test.step("2. Check the checkbox of recurring invoice number '123456' in the table", async () => {
      const checkbox = invoiceRow.getByRole('checkbox');
      await checkbox.check();
      await expect(checkbox).toBeChecked();
      await expect(bulkActions).toBeEnabled();
    });

    // 3. Click on the 'Actions' dropdown button
    await test.step("3. Click on the 'Actions' dropdown button", async () => {
      await bulkActions.click();
      await expect(stopButton).toBeVisible();
    });

    // 4. Click on the 'Stop' button
    await test.step("4. Click on the 'Stop' button", async () => {
      await stopButton.click();
      await expect(invoiceRow.getByRole('cell', { name: 'Paused', exact: true })).toBeVisible();
    });

    // 5. Click on 'Dashboard' in the sidebar
    await test.step("5. Click on 'Dashboard' in the sidebar", async () => {
      await page.getByRole('navigation').getByRole('link', { name: 'Dashboard', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();

      const upcomingHeading = page.getByRole('heading', {
        name: 'Upcoming Recurring Invoices',
        exact: true,
      });
      await expect(upcomingHeading).toBeVisible();
      const upcomingPanel = upcomingHeading.locator('xpath=ancestor::*[.//table][1]');
      const upcomingTable = upcomingPanel.getByRole('table');
      await expect(upcomingTable).toBeVisible();
      await expect(upcomingTable.getByRole('cell', { name: 'No records found', exact: true })).toBeVisible();
      await expect(upcomingTable.getByRole('link')).toHaveCount(0);
    });
  });
});
