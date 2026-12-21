// seed: tests/pw-agents/seed.spec.ts
import { test, expect, type Page } from '@playwright/test';

const definitionOf = (page: Page, term: string) =>
  page
    .getByRole('main')
    .getByRole('term')
    .filter({ hasText: new RegExp(`^${term}$`) })
    .locator('xpath=following-sibling::*[1]');

const money = (value: string) => Number(value.replace(/[^0-9.\-]/g, ''));

test.describe('Create Invoice', () => {
  test('Create Invoice', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();

    const itemsTable = page
      .getByRole('main')
      .getByRole('table')
      .filter({ has: page.getByRole('columnheader', { name: 'Unit Cost', exact: true }) });
    const itemRows = itemsTable
      .getByRole('rowgroup')
      .nth(1)
      .getByRole('row')
      .filter({ hasNot: page.getByRole('button', { name: 'Add Item', exact: true }) });

    // 1. From the dashboard click 'Invoices' in the sidebar
    await test.step("1. From the dashboard click 'Invoices' in the sidebar", async () => {
      await page
        .getByRole('navigation')
        .getByRole('link', { name: 'Invoices', exact: true })
        .click();
      const invoicesTable = page.getByRole('main').getByRole('table');
      await expect(invoicesTable).toBeVisible();
      await expect(invoicesTable.getByRole('row').nth(1)).toBeVisible();
    });

    // 2. Click 'New Invoice'
    await test.step("2. Click 'New Invoice'", async () => {
      await page.getByRole('main').getByRole('link', { name: 'New Invoice', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'New Invoice', exact: true })).toBeVisible();
      await expect(
        page.getByRole('navigation', { name: 'Tabs' }).getByRole('link', { name: 'Create', exact: true }),
      ).toBeVisible();
    });

    // 3. Click 'company_name' in 'Client' dropdown
    await test.step("3. Click 'company_name' in 'Client' dropdown", async () => {
      await page
        .getByRole('listbox', { name: 'Client', exact: true })
        .getByRole('option', { name: 'company_name', exact: true })
        .click();
      await expect(page.getByRole('combobox', { name: 'Client', exact: true })).toHaveValue('company_name');
      await expect(page.getByRole('main').getByText('Contacts', { exact: true })).toBeVisible();
      await expect(page.getByRole('checkbox', { name: 'first_name last_name', exact: true })).toBeVisible();
    });

    // 4. Click '+ Add Item'
    await test.step("4. Click '+ Add Item'", async () => {
      await page.getByRole('button', { name: 'Add Item', exact: true }).click();
      await expect(itemRows).toHaveCount(1);
      const quantity = itemRows.first().getByRole('cell').nth(3).getByRole('textbox');
      await expect(quantity).toHaveValue('1');
    });

    // 5. Type '200' in 'Unit Cost'
    await test.step("5. Type '200' in 'Unit Cost'", async () => {
      const unitCost = itemRows.first().getByRole('cell').nth(2).getByRole('textbox');
      await unitCost.fill('200');
      await expect(unitCost).toHaveValue('200');
    });

    // 6. Click 'Save'
    await test.step("6. Click 'Save'", async () => {
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page).toHaveURL(/\/invoices\/[^/]+\/edit/);
      await expect(page.getByRole('heading', { name: 'Edit Invoice', exact: true })).toBeVisible();
      await expect.poll(async () => money(await definitionOf(page, 'Subtotal').innerText())).toBe(200);

      await page.reload();
      await expect(page.getByRole('heading', { name: 'Edit Invoice', exact: true })).toBeVisible();
      await expect.poll(async () => money(await definitionOf(page, 'Subtotal').innerText())).toBe(200);
    });
  });
});
