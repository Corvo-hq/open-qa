// seed: tests/pw-agents/seed.spec.ts
import { test, expect, type Page } from '@playwright/test';

const definitionOf = (page: Page, term: string) =>
  page
    .getByRole('main')
    .getByRole('term')
    .filter({ hasText: new RegExp('^' + term + '$') })
    .locator('xpath=following-sibling::*[1]');

const money = (value: string) => Number(value.replace(/[^0-9.\-]/g, ''));

test.describe('View Invoice Details', () => {
  test('View Invoice Details', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Dashboard', exact: true })).toBeVisible();

    // 1. From the dashboard click 'Invoices' in the sidebar
    await test.step("1. From the dashboard click 'Invoices' in the sidebar", async () => {
      await page
        .getByRole('navigation')
        .getByRole('link', { name: 'Invoices', exact: true })
        .click();

      const invoicesTable = page.getByRole('main').getByRole('table');
      await expect(invoicesTable).toBeVisible();
      await expect(
        invoicesTable.getByRole('columnheader', { name: 'Number', exact: true }),
      ).toBeVisible();
      await expect(invoicesTable.getByRole('row').nth(1)).toBeVisible();
    });

    // 2. Click the invoice number '123456'
    await test.step("2. Click the invoice number '123456'", async () => {
      await page
        .getByRole('main')
        .getByRole('table')
        .getByRole('link', { name: '123456', exact: true })
        .click();
      await expect(page.getByRole('heading', { name: 'Edit Invoice', exact: true })).toBeVisible();

      const productsTable = page
        .getByRole('main')
        .getByRole('table')
        .filter({
          has: page.getByRole('columnheader', { name: 'Unit Cost', exact: true }),
        });
      const itemRows = productsTable
        .getByRole('rowgroup')
        .nth(1)
        .getByRole('row')
        .filter({
          hasNot: page.getByRole('button', { name: 'Add Item', exact: true }),
        });

      await expect(productsTable).toBeVisible();
      await expect(itemRows.first()).toBeVisible();
      expect(await itemRows.count()).toBeGreaterThan(0);

      let calculatedSubtotal = 0;
      const itemCount = await itemRows.count();

      for (let i = 0; i < itemCount; i++) {
        const cells = itemRows.nth(i).getByRole('cell');
        const unitCost = money(await cells.nth(2).getByRole('textbox').inputValue());
        const quantity = Number(await cells.nth(3).getByRole('textbox').inputValue());
        const lineTotal = money(await cells.nth(4).innerText());

        expect(
          lineTotal,
          'Product ' + (i + 1) + ' line total should equal unit cost times quantity',
        ).toBeCloseTo(unitCost * quantity, 2);
        calculatedSubtotal += lineTotal;
      }

      const subtotal = money(await definitionOf(page, 'Subtotal').innerText());
      expect(subtotal).toBeCloseTo(calculatedSubtotal, 2);
    });
  });
});
