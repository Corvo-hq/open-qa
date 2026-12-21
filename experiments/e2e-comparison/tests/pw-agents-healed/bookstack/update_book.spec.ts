import { test, expect } from '@playwright/test';

// seed: tests/pw-agents/seed.spec.ts
test.describe('Update Book', () => {
  test('Update Book', async ({ page }) => {
    const booksNavigationLink = page.locator('#header').getByRole('link', { name: 'Books', exact: true });
    const nameField = page.getByRole('textbox', { name: 'Name', exact: true });
    const saveBookButton = page.getByRole('button', { name: 'Save Book', exact: true });
    const mainContent = page.getByRole('main');

    // 1. From the dashboard click 'Books' link in navigation
    await test.step("1. From the dashboard click 'Books' link in navigation", async () => {
      await page.goto('/');
      await booksNavigationLink.click();
      await expect(mainContent.getByRole('heading', { name: 'Books', exact: true, level: 1 })).toBeVisible();
    });

    // 2. Click on book title 'Book'
    await test.step("2. Click on book title 'Book'", async () => {
      await mainContent.getByRole('heading', { name: 'Book', exact: true, level: 2 }).click();
      await expect(mainContent.getByRole('heading', { name: 'Book', exact: true, level: 1 })).toBeVisible();
    });

    // 3. Click on 'Edit' link
    await test.step("3. Click on 'Edit' link", async () => {
      await page.getByRole('link', { name: 'Edit', exact: true }).click();
      await expect(mainContent.getByRole('heading', { name: 'Edit Book', exact: true, level: 1 })).toBeVisible();
      await expect(nameField).toHaveValue('Book');
    });

    // 4. Replace Name field with 'Updated Book'
    await test.step("4. Replace Name field with 'Updated Book'", async () => {
      await nameField.fill('Updated Book');
      await expect(nameField).toHaveValue('Updated Book');
    });

    // 5. Replace Description field with 'Updated Book Description'
    await test.step("5. Replace Description field with 'Updated Book Description'", async () => {
      const descriptionEditor = page
        .locator('iframe[title="Rich Text Area"]')
        .contentFrame()
        .getByLabel('Rich Text Area. Press ALT-0');
      await descriptionEditor.fill('Updated Book Description');
      await expect(descriptionEditor).toHaveText('Updated Book Description');
    });

    // 6. Scroll the page down
    await test.step('6. Scroll the page down', async () => {
      await saveBookButton.scrollIntoViewIfNeeded();
      await expect(page.getByRole('link', { name: 'Cancel', exact: true })).toBeVisible();
      await expect(saveBookButton).toBeVisible();
    });

    // 7. Click 'Save Book' button
    await test.step("7. Click 'Save Book' button", async () => {
      await saveBookButton.click();
      await expect(page).toHaveTitle(/Updated Book/);
    });

    // 8. Click 'Books' link in navigation
    await test.step("8. Click 'Books' link in navigation", async () => {
      await booksNavigationLink.click();
      await expect(mainContent.getByRole('heading', { name: 'Updated Book', exact: true, level: 2 })).toBeVisible();
      await expect(mainContent.getByText('Updated Book Description', { exact: true })).toBeVisible();
      await expect(mainContent.getByRole('heading', { name: 'Book1', exact: true, level: 2 })).toBeVisible();
      await expect(mainContent.getByRole('heading', { name: 'Book2', exact: true, level: 2 })).toBeVisible();
      await expect(mainContent.getByRole('heading', { name: 'Book', exact: true, level: 2 })).toHaveCount(0);
    });
  });
});
