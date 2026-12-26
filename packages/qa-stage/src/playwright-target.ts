import type { Locator, Page } from "playwright";
import type { JsonObject } from "@corvo/qa-engine/protocol";

// Measure in the element's owning frame. Ref locators can cross frame boundaries.
export async function playwrightTarget(
  locator: Locator,
  page: Page,
  role: string,
  name: string
): Promise<JsonObject> {
  const handle = await locator.elementHandle();
  try {
    const frame = await handle?.ownerFrame();
    if (!frame) throw new Error("Cannot identify the target frame");
    const options = { name, exact: true };
    const matchRole = role as Parameters<Page["getByRole"]>[0];
    const count = role ? await frame.getByRole(matchRole, options).count() : 0;
    const href = await locator.evaluate(
      (el) => el.closest("a[href]")?.getAttribute("href") ?? null
    );
    const info = { frame: frame === page.mainFrame() ? "main" : frame.url(), count, href };
    const ancestors = locator.locator(
      "xpath=ancestor::*[self::nav or self::main or self::header or self::footer or self::aside or @role]"
    );
    for (const ancestor of (await ancestors.all()).reverse()) {
      const tree = await ancestor.ariaSnapshotJSON();
      const landmark = tree[0];
      if (
        !landmark ||
        ![
          "navigation",
          "banner",
          "contentinfo",
          "main",
          "complementary",
          "region",
          "form",
        ].includes(landmark.role)
      )
        continue;
      const scope = frame.getByRole(landmark.role as typeof matchRole, {
        name: landmark.name ?? "",
        exact: true,
      });
      if ((await scope.count()) === 1 && (await scope.getByRole(matchRole, options).count()) === 1)
        return { ...info, landmark: { role: landmark.role, name: landmark.name ?? "" } };
    }
    return { ...info, landmark: null };
  } finally {
    await handle?.dispose();
  }
}
