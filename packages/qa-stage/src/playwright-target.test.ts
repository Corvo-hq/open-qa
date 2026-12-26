import { chromium } from "playwright";
import { expect, it } from "vitest";
import { hitLocator, playwrightTarget } from "./playwright-target";

it("measures a pixel click on a nested glyph against its actual landmark", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<header><a href="/updates">Updates</a></header><footer><a href="/news"><span>Updates</span></a></footer>'
    );
    const glyph = await page.locator("footer span").boundingBox();
    const hit = await hitLocator(page, { x: glyph!.x + 2, y: glyph!.y + 2 });
    expect(hit).toBeDefined();
    expect(await playwrightTarget(hit!, page, "link", "Updates")).toEqual({
      frame: "main",
      count: 2,
      href: "/news",
      landmark: { role: "contentinfo", name: "" },
    });
  } finally {
    await browser.close();
  }
});
