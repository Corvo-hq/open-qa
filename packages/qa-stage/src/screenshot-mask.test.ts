import { chromium } from "playwright";
import sharp from "sharp";
import { it, expect, vi } from "vitest";
import { maskedScreenshot, setScreenshotPolicy } from "./screenshot-mask";

it("obscures DOM secrets, revealed passwords, configured regions and embedded frames before returning pixels", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 400, height: 300 },
      deviceScaleFactor: 2,
    });
    await page.setContent(
      `<style>*{margin:0}body{background:white}p,input,aside,iframe{position:absolute;left:20px;width:160px;height:30px;background:lime;border:0;font:20px monospace}input{top:50px}aside{top:100px}iframe{top:150px}</style><p>fake-registered</p><input type=password value="fake-pass"><aside aria-label="private">custom</aside><iframe srcdoc="<input value='fake-frame'>"></iframe>`
    );
    await page.locator("input").evaluate((el) => el.setAttribute("type", "text"));
    setScreenshotPolicy(page, new Set(["fake-registered"]), ['[aria-label="private"]']);
    for (const scale of ["css", "device"] as const) {
      const { buffer, masked } = await maskedScreenshot(page, { scale });
      expect(masked).toBe(true);
      const { data, info } = await sharp(buffer)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const factor = info.width / 400;
      const pixel = (x: number, y: number) =>
        Array.from(
          data.subarray(
            (y * factor * info.width + x * factor) * 3,
            (y * factor * info.width + x * factor) * 3 + 3
          )
        );
      for (const y of [10, 60, 110, 160]) expect(pixel(25, y)).toEqual([0, 0, 0]);
      expect(pixel(380, 250)).toEqual([255, 255, 255]);
    }
    const clip = await maskedScreenshot(page, {
      scale: "css",
      clip: { x: 20, y: 0, width: 40, height: 20 },
    });
    expect((await sharp(clip.buffer).stats()).channels[0]?.max).toBe(0);
    const values = new Set<string>();
    setScreenshotPolicy(page, values, []);
    await page.setContent(
      '<p style="position:absolute;left:0;top:0;margin:0;font:20px monospace">late-<strong>bound</strong></p>'
    );
    values.add("late-bound");
    const split = await maskedScreenshot(page, {
      scale: "css",
      clip: { x: 2, y: 5, width: 100, height: 12 },
    });
    expect(split.masked).toBe(true);
    expect(
      (await sharp(split.buffer).removeAlpha().raw().toBuffer()).every((channel) => channel === 0)
    ).toBe(true);
    await page.setContent('<div style="filter:drop-shadow(60px 0 red)"><b>late-bound</b></div>');
    expect(await maskedScreenshot(page)).toMatchObject({ masked: false, available: false });
    await page.setContent("<canvas width=40 height=40></canvas>");
    expect(await maskedScreenshot(page)).toMatchObject({ masked: false, available: true });
    const capture = page.screenshot.bind(page);
    vi.spyOn(page, "screenshot").mockImplementationOnce(async (options) => {
      await page.setContent("<p>Document replaced during capture</p>");
      return capture(options);
    });
    expect(await maskedScreenshot(page)).toMatchObject({ masked: false, available: false });
    setScreenshotPolicy(page, new Set(), ["["]);
    const fallback = await maskedScreenshot(page);
    expect(fallback.masked).toBe(false);
    expect((await sharp(fallback.buffer).stats()).channels.every((c) => c.max === 0)).toBe(true);
  } finally {
    await browser.close();
  }
});
