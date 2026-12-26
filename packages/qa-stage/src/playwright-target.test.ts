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

it("uses a unique structural container for same-name links and ignores layout-only pixel hits", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<main><section><h1>Workshops</h1><a href="/more">More</a></section><section><h2>Supplies</h2><a href="/more">More</a></section><div role="main" style="height:80px">Plain card</div></main>'
    );
    const target = await playwrightTarget(page.locator("section a").first(), page, "link", "More");
    expect(target).toMatchObject({
      count: 2,
      landmark: null,
      structure: { selector: "section", heading: "Workshops" },
    });
    const card = (await page.getByText("Plain card").boundingBox())!;
    expect(await hitLocator(page, { x: card.x + 4, y: card.y + 4 })).toBeUndefined();
  } finally {
    await browser.close();
  }
});
