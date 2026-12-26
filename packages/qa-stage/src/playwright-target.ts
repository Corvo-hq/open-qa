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
    // Taking an aria snapshot of each ancestor can invalidate the live ref used by the next click.
    const ancestors = await locator.evaluate((el) => {
      const implicit: Record<string, string> = {
        NAV: "navigation",
        MAIN: "main",
        HEADER: "banner",
        FOOTER: "contentinfo",
        ASIDE: "complementary",
      };
      const result = [];
      for (let node = el.parentElement; node; node = node.parentElement) {
        const role = node.getAttribute("role") ?? implicit[node.tagName];
        if (
          role &&
          [
            "banner",
            "navigation",
            "main",
            "contentinfo",
            "complementary",
            "region",
            "form",
          ].includes(role)
        ) {
          const labels = node
            .getAttribute("aria-labelledby")
            ?.split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" ")
            .trim();
          result.push({ role, name: labels || node.getAttribute("aria-label") || "" });
        }
      }
      return result;
    });
    for (const landmark of ancestors) {
      const scope = frame.getByRole(landmark.role as typeof matchRole, {
        name: landmark.name,
        exact: true,
      });
      if (
        (await scope.count()) === 1 &&
        (await scope.evaluate((el, target) => el.contains(target), handle!)) &&
        (await scope.getByRole(matchRole, options).count()) === 1
      )
        return { ...info, landmark };
    }
    return { ...info, landmark: null };
  } finally {
    await handle?.dispose();
  }
}
