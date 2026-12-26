import { errors, type Locator, type Page } from "playwright";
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

// A pixel recording retains its original target for replay. Export only uses
// the locator if it still contains the actual hit point when measured.
export async function hitLocator(page: Page, point: { x: number; y: number }) {
  const selector = await page.evaluate(({ x, y }) => {
    let node = document
      .elementFromPoint(x, y)
      ?.closest("a[href],button,input,textarea,select,[role]");
    if (!node) return null;
    const path: string[] = [];
    while (node && node !== document.documentElement) {
      const parent: Element | null = node.parentElement;
      if (!parent) return null;
      path.unshift(":nth-child(" + ([...parent.children].indexOf(node) + 1) + ")");
      node = parent;
    }
    return ["html", ...path].join(" > ");
  }, point);
  if (!selector) return undefined;
  const locator = page.locator(selector);
  if (
    (await locator.count()) !== 1 ||
    !(await locator.evaluate(
      (node, { x, y }) => node.contains(document.elementFromPoint(x, y)),
      point
    ))
  )
    return undefined;
  return locator;
}
export async function waitForRecordedLink(
  page: Page,
  before: string,
  href: unknown,
  signal?: AbortSignal
) {
  if (
    typeof href !== "string" ||
    !URL.canParse(href, before) ||
    new URL(href, before).href === before ||
    page.url() !== before
  )
    return;
  try {
    await page.waitForURL((url) => url.href !== before, { timeout: 3000, signal });
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
  }
}
