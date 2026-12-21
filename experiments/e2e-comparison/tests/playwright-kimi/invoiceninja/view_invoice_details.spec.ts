import { expect, test } from "@playwright/test";

const numericAmount = (value: string) => Number(value.replace(/[^0-9.\-]/g, ""));

test("View Invoice Details", async ({ page }) => {
  await page.goto("/");

  await test.step("1. From the dashboard click 'Invoices' in the sidebar", async () => {
    await page.getByRole("link", { name: "Invoices", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Invoices", exact: true })).toBeVisible();
    await expect(page.getByRole("table")).toBeVisible();
  });

  await test.step("2. Click the invoice number '123456'", async () => {
    await page.getByRole("link", { name: "123456", exact: true }).click();

    await expect(
      page.getByRole("heading", { name: "Edit Invoice", exact: true }),
    ).toBeVisible();

    const table = page.getByRole("table").filter({
      has: page.getByRole("columnheader", { name: "Unit Cost", exact: true }),
    });
    await expect(table).toBeVisible();
    const subtotal = page
      .getByText("Subtotal", { exact: true })
      .locator("xpath=ancestor::dt[1]")
      .locator("..")
      .locator("dd");
    await expect(subtotal).toBeVisible();

    await expect
      .poll(async () => {
        const lines = await table.locator("tbody tr").evaluateAll((rows) =>
          rows.filter((row) => row.querySelectorAll("input").length >= 3).map((row) => {
            const inputs = row.querySelectorAll("input");
            return {
              unitCost: (inputs[1] as HTMLInputElement | undefined)?.value ?? "",
              quantity: (inputs[2] as HTMLInputElement | undefined)?.value ?? "",
              lineTotal: row.querySelectorAll("td")[4]?.textContent ?? "",
            };
          }),
        );
        const ready =
          lines.length > 0 &&
          lines.every((line) => line.unitCost !== "" && line.quantity !== "");
        const calculatedSubtotal = lines.reduce(
          (sum, line) => sum + numericAmount(line.lineTotal),
          0,
        );

        return {
          ready,
          everyLineMatches:
            ready &&
            lines.every(
              (line) =>
                Math.abs(
                  numericAmount(line.unitCost) * numericAmount(line.quantity) -
                    numericAmount(line.lineTotal),
                ) < 0.005,
            ),
          subtotalMatches:
            ready &&
            Math.abs(calculatedSubtotal - numericAmount(await subtotal.innerText())) < 0.005,
        };
      })
      .toEqual({ ready: true, everyLineMatches: true, subtotalMatches: true });
  });
});
