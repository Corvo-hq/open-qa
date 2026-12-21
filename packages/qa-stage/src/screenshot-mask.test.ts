import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import sharp from "sharp";
import { it, expect, vi } from "vitest";
import { maskedScreenshot, setScreenshotPolicy, validMaskSelector } from "./screenshot-mask";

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
    expect((await sharp(clip.buffer).removeAlpha().raw().toBuffer()).every((v) => v === 0)).toBe(
      true
    );
    const values = new Set<string>();
    setScreenshotPolicy(page, values, []);
    await page.setContent(
      '<p style="position:absolute;left:0;top:0;margin:0;font:20px monospace"><span style="text-transform:uppercase">late-</span><strong>bound</strong></p>'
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
    const shadow = await maskedScreenshot(page);
    expect(shadow.masked).toBe(true);
    expect(await sample(shadow.buffer, 210, 30)).toEqual([0, 0, 0]);
    await page.setContent("<canvas width=40 height=40></canvas>");
    expect(await maskedScreenshot(page)).toMatchObject({ masked: false });
    const capture = page.screenshot.bind(page);
    vi.spyOn(page, "screenshot").mockImplementationOnce(async (options) => {
      await page.setContent("<input><p>Document replaced during capture</p>");
      return capture(options);
    });
    expect(await maskedScreenshot(page)).toMatchObject({ masked: true });
    setScreenshotPolicy(page, new Set(), []);
    const fallback = await maskedScreenshot(page, { mask: ["["] });
    expect(fallback.masked).toBe(false);
    expect((await sharp(fallback.buffer).stats()).channels[0]?.max).toBe(255);
  } finally {
    await browser.close();
  }
});

async function sample(png: Buffer, x: number, y: number) {
  return Array.from(
    await sharp(png)
      .extract({ left: x, top: y, width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer()
  );
}

it("masks XHTML form controls and the complete frame", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("http://synthetic.test/", (route) =>
      route.fulfill({
        contentType: "application/xhtml+xml",
        body: '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:h="http://www.w3.org/1999/xhtml"><head><style>*{margin:0}input,textarea,select,iframe{display:block;width:100px;height:30px;background:lime;border:0;box-sizing:border-box}</style></head><body><input value="fixture"/><textarea>fixture</textarea><select><option>fixture</option></select><iframe src="about:blank"></iframe><h:input value="fixture"/></body></html>',
      })
    );
    await page.goto("http://synthetic.test/");
    setScreenshotPolicy(page, new Set(), []);
    const shot = await maskedScreenshot(page);
    expect(shot.masked).toBe(true);
    for (const y of [10, 40, 70, 100, 130])
      expect(await sample(shot.buffer, 40, y)).toEqual([0, 0, 0]);
    expect(await sample(shot.buffer, 180, 40)).toEqual([255, 255, 255]);
  } finally {
    await browser.close();
  }
});

it("maps clipped DPR pixels after scrolling and covers marked descendants and closed shadow targets", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 400, height: 300 },
      deviceScaleFactor: 2,
    });
    await page.setContent(
      '<style>*{margin:0}body{height:2000px;width:1000px;background:white}.tile{position:absolute;width:30px;height:24px;background:lime;top:710px}</style><div contenteditable="" class="tile" style="left:160px"></div><div data-open-qa-redact="" class="tile" style="left:210px"><i style="position:absolute;left:45px;width:20px;height:20px;background:red"></i></div><section class="tile" style="left:310px"></section><article class="tile" style="left:380px;overflow:auto"><p style="height:90px"></p><input style="background:lime" /></article>'
    );
    await page.evaluate(() => {
      document.querySelector("section")!.attachShadow({ mode: "closed" }).innerHTML =
        '<b class="private" style="display:block;height:100%;background:red"></b>';
      window.scrollTo(100, 650);
      document.querySelector("article")!.scrollTop = 90;
    });
    setScreenshotPolicy(page, new Set(), [".private"]);
    const shot = await maskedScreenshot(page, { clip: { x: 40, y: 40, width: 290, height: 70 } });
    expect(shot.masked).toBe(true);
    for (const x of [60, 110, 160, 215, 285])
      expect(await sample(shot.buffer, (x - 40) * 2, 60)).toEqual([0, 0, 0]);
    // The antialiasing guard reaches exactly two device pixels past the element.
    expect(await sample(shot.buffer, 38, 60)).toEqual([0, 0, 0]);
    expect(await sample(shot.buffer, 37, 60)).toEqual([255, 255, 255]);
  } finally {
    await browser.close();
  }
});

it("keeps useful pixels with a large editor, paint effects and opaque CSS images", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 600, height: 500 } });
    setScreenshotPolicy(page, new Set(), []);
    await page.setContent(
      "<style>body{background:white;text-shadow:1px 1px 1px red;filter:grayscale(1)} article{width:180px;height:300px;overflow:hidden;background:lime} b{display:inline-block}</style><article contenteditable>" +
        "<b>x</b>".repeat(1000) +
        "</article>"
    );
    const shot = await maskedScreenshot(page);
    expect(shot.masked).toBe(true);
    expect(await sample(shot.buffer, 65, 60)).toEqual([0, 0, 0]);
    expect(await sample(shot.buffer, 520, 400)).toEqual([255, 255, 255]);
    for (const css of [
      "background-image",
      "border-image-source",
      "list-style-image",
      "mask-image",
      "content",
    ]) {
      await page.setContent(
        '<div style="width:80px;height:50px;' +
          css +
          ':url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)"></div>'
      );
      expect((await maskedScreenshot(page)).masked, css).toBe(false);
    }
  } finally {
    await browser.close();
  }
});

it("retries changed style generation but verifies a frame when newly registered values are absent", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<div style="background:lime;width:50px;height:50px"></div>');
    const values = new Set<string>();
    setScreenshotPolicy(page, values, []);
    const capture = page.screenshot.bind(page);
    for (const mode of ["generation", "registry"]) {
      const spy = vi.spyOn(page, "screenshot").mockImplementation(async (options) => {
        if (mode === "registry") values.add("unused-" + values.size);
        else
          await page.evaluate(() => {
            const el = document.querySelector("div")!;
            el.style.width = "60px";
            el.getBoundingClientRect();
            el.style.width = "50px";
            el.getBoundingClientRect();
          });
        return capture(options);
      });
      const shot = await maskedScreenshot(page);
      expect(shot.masked, mode).toBe(mode === "registry");
      expect(await sample(shot.buffer, 20, 20)).toEqual([0, 255, 0]);
      expect(spy).toHaveBeenCalledTimes(mode === "registry" ? 1 : 2);
      spy.mockRestore();
    }
  } finally {
    await browser.close();
  }
});

it("accounts for a pinch-zoomed visual viewport and detects scrolling without a style change", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 400, height: 300 },
      isMobile: true,
      deviceScaleFactor: 2,
    });
    await page.setContent(
      '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{height:1800px;background:white}input{position:absolute;left:90px;top:50px;width:20px;height:20px;background:lime;border:0}</style><input>'
    );
    setScreenshotPolicy(page, new Set(), []);
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    const zoomed = await maskedScreenshot(page, { scale: "css" });
    expect(zoomed.masked).toBe(true);
    expect(await sample(zoomed.buffer, 200, 120)).toEqual([0, 0, 0]);
    expect(await sample(zoomed.buffer, 100, 60)).toEqual([255, 255, 255]);
    const capture = page.screenshot.bind(page);
    vi.spyOn(page, "screenshot").mockImplementation(async (options) => {
      await page.evaluate(() => scrollTo(0, scrollY === 0 ? 100 : 0));
      return capture(options);
    });
    expect((await maskedScreenshot(page)).masked).toBe(false);
    await session.detach();
  } finally {
    await browser.close();
  }
});

it("normalizes both sides across line breaks, zero-width and templated text without masking short fragments", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 200 } });
    await page.setContent(
      "<style>*{margin:0}p{font:20px/25px monospace;color:red}aside{background:lime;height:25px}</style><p>FAKE<br><span>\n 12\u200b</span><b>3\u00ad4</b></p><aside>A</aside>"
    );
    setScreenshotPolicy(page, new Set(["FA KE\n1234"]), []);
    const shot = await maskedScreenshot(page);
    expect(shot.masked).toBe(true);
    expect(await sample(shot.buffer, 8, 8)).toEqual([0, 0, 0]);
    expect(await sample(shot.buffer, 30, 35)).toEqual([0, 0, 0]);
    setScreenshotPolicy(page, new Set([" \n A "]), []);
    const short = await maskedScreenshot(page);
    expect(short.masked).toBe(true);
    expect(await sample(short.buffer, 4, 65)).not.toEqual([0, 0, 0]);
    await page.setContent(
      '<article style="columns:2;width:300px;height:75px;background:lime"><div style="height:70px"></div>fake-column</article>'
    );
    setScreenshotPolicy(page, new Set(["fake-column"]), []);
    const columns = await maskedScreenshot(page, { verifyPoint: { x: 380, y: 140 } });
    expect(columns.pointVerified).toBe(false);
    expect(columns.masked).toBe(false);
    expect(await sample(columns.buffer, 250, 66)).toEqual([0, 0, 0]);
    expect(await sample(columns.buffer, 310, 70)).toEqual([255, 255, 255]);
  } finally {
    await browser.close();
  }
});

it("retains early registry matches on overflow and distinguishes translations from unbounded ink", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    setScreenshotPolicy(
      page,
      new Set(["fixture-value", ...Array.from({ length: 2500 }, (_, i) => "unused-" + i)]),
      []
    );
    await page.setContent("<b>fixture-value</b><pre>" + "z".repeat(30000) + "</pre>");
    const budget = await maskedScreenshot(page);
    expect(budget.masked).toBe(false);
    expect(await sample(budget.buffer, 15, 15)).toEqual([0, 0, 0]);
    setScreenshotPolicy(page, new Set(["fixture-value"]), []);
    for (const [css, verified] of [
      ["transform:translate(-2px, 3px)", true],
      ["transform:scale(1.1)", false],
      ["-webkit-box-reflect:below", false],
      ["filter:url(#shadow)", false],
    ] as const) {
      await page.setContent('<article style="' + css + '">fixture-value</article>');
      expect((await maskedScreenshot(page)).masked, css).toBe(verified);
    }
  } finally {
    await browser.close();
  }
});

it("covers both sampled locations and the space between them, and checks a replay point independently of unrelated motion", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    setScreenshotPolicy(page, new Set(["moving-secret"]), []);
    await page.setContent('<i style="position:absolute;top:10px;left:10px">moving-secret</i>');
    const capture = page.screenshot.bind(page);
    const spy = vi.spyOn(page, "screenshot").mockImplementation(async (options) => {
      await page.locator("i").evaluate((el) => {
        el.style.left = el.style.left === "10px" ? "210px" : "10px";
      });
      return capture(options);
    });
    const shot = await maskedScreenshot(page, {
      verifyPoint: { x: 500, y: 100 },
      mask: [".optional"],
    });
    expect(shot).toMatchObject({ masked: false, pointVerified: true });
    for (const x of [20, 160, 230]) expect(await sample(shot.buffer, x, 15)).toEqual([0, 0, 0]);
    expect(spy.mock.calls.at(-1)?.[0]?.mask).toBeUndefined();
    expect((await maskedScreenshot(page, { verifyPoint: { x: 160, y: 15 } })).pointVerified).toBe(
      false
    );
    // A replaced text node has no matching backend ID in the later scan.
    spy.mockImplementation(async (options) => {
      const png = await capture(options);
      await page.locator("i").evaluate((el) => {
        const fresh = el.cloneNode(true) as HTMLElement;
        fresh.style.left = el.style.left === "10px" ? "210px" : "10px";
        el.replaceWith(fresh);
      });
      return png;
    });
    const replaced = await maskedScreenshot(page);
    expect(replaced.masked).toBe(false);
    for (const x of [20, 230]) expect(await sample(replaced.buffer, x, 15)).toEqual([0, 0, 0]);
  } finally {
    await browser.close();
  }
});

it("uses locator masks when snapshots fail and keeps text matches when selector lookup fails", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(
      '<input style="position:absolute;left:10px;top:10px;width:100px;height:20px;background:lime"><aside class="private" style="position:absolute;left:200px;top:10px;width:40px;height:30px;background:lime"></aside><p style="position:absolute;top:70px;margin:0">fixture-value</p>'
    );
    setScreenshotPolicy(page, new Set(["fixture-value"]), [".private", "*|div.acct"]);
    const session = await page.context().newCDPSession(page);
    vi.spyOn(page.context(), "newCDPSession").mockResolvedValue(session);
    const send = session.send.bind(session);
    let failure = "DOMSnapshot.captureSnapshot";
    const requests = vi.spyOn(session, "send").mockImplementation(async (method, params) => {
      if (method === failure) throw new Error("Synthetic scan failure");
      return send(method, params);
    });
    const fallback = await maskedScreenshot(page);
    expect(fallback.masked).toBe(false);
    expect(await sample(fallback.buffer, 215, 20)).toEqual([0, 0, 0]);
    expect(await sample(fallback.buffer, 30, 20)).toEqual([0, 0, 0]);
    expect(requests.mock.calls.at(-1)?.[0]).toBe("DOM.disable");
    failure = "DOM.getDocument";
    const partial = await maskedScreenshot(page);
    expect(partial.masked).toBe(false);
    expect(await sample(partial.buffer, 20, 75)).toEqual([0, 0, 0]);
  } finally {
    await browser.close();
  }
});

it("matches short registered literals without folding separators or affecting unrelated replay points", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    expect(await validMaskSelector(page, String.raw`.md\:before\:block`)).toBe(true);
    setScreenshotPolicy(page, new Set(["123\n"]), []);
    await page.setContent('<p style="margin:0;font:20px monospace">CVC <span>1</span>23</p>');
    const match = await maskedScreenshot(page);
    expect(match.masked).toBe(true);
    expect(await sample(match.buffer, 70, 18)).toEqual([0, 0, 0]);
    await page.setContent('<p style="margin:0;font:20px monospace;background:lime">1 2 3</p>');
    const spaced = await maskedScreenshot(page);
    expect(spaced.masked).toBe(false);
    expect(await sample(spaced.buffer, 25, 15)).toEqual([0, 0, 0]);
    await page.setContent('<p style="margin:0;font:20px monospace">12<br>3</p>');
    expect((await maskedScreenshot(page)).masked).toBe(false);
    setScreenshotPolicy(page, new Set(["1", "12", "123"]), []);
    await page.setContent('<p style="margin:0;font:20px monospace;background:lime">12 and 1</p>');
    const absent = await maskedScreenshot(page, { verifyPoint: { x: 18, y: 10 } });
    expect(absent).toMatchObject({ masked: true, pointVerified: true });
    expect(await sample(absent.buffer, 25, 15)).toEqual([0, 255, 0]);
  } finally {
    await browser.close();
  }
});

it("validates every branch of forgiving CSS functions", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const selector of [
      ":is(.card, #pin)",
      ":where(input, [data-field])",
      ":where(:is(.one, .two), :not(.three))",
      '[data-note=":is("]',
      String.raw`.md\:before\:block`,
    ])
      expect(await validMaskSelector(page, selector), selector).toBe(true);
    for (const selector of [
      ':is(.card:has-text("SSN"))',
      ":where(.valid, :nonexistent)",
      ':is(:where(.one, .card:has-text("SSN")))',
      ":where(.ok, > .bad)",
      ":IS(.card:madeup)",
    ])
      expect(await validMaskSelector(page, selector), selector).toBe(false);
  } finally {
    await browser.close();
  }
});

it("cancels an in-flight layout scan and detaches its session while the renderer is busy", async () => {
  let started!: () => void;
  const rendererBlocked = new Promise<void>((resolve) => {
    started = resolve;
  });
  let held: ServerResponse | undefined;
  const server = createServer((request, response) => {
    if (request.url === "/hold") {
      held = response;
      response.setTimeout(2000, () => response.end());
      started();
    } else response.end("<body>ready</body>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    setScreenshotPolicy(page, new Set(), []);
    const session = await page.context().newCDPSession(page);
    vi.spyOn(page.context(), "newCDPSession").mockResolvedValueOnce(session);
    const detach = vi.spyOn(session, "detach");
    const controller = new AbortController();
    const send = session.send.bind(session);
    vi.spyOn(session, "send").mockImplementation(async (method, params) => {
      const forward = () => send(method, params);
      if (method === "DOMSnapshot.captureSnapshot") {
        // A synchronous XHR holds the renderer without consuming a CPU core.
        void page
          .evaluate(() => {
            const request = new XMLHttpRequest();
            request.open("GET", "/hold", false);
            request.send();
          })
          .catch(() => {});
        await rendererBlocked;
        const scan = forward();
        setImmediate(() => controller.abort(new Error("Synthetic cancellation")));
        return scan;
      }
      return forward();
    });
    await expect(maskedScreenshot(page, { signal: controller.signal })).rejects.toThrow(
      "Synthetic cancellation"
    );
    expect(held?.writableEnded).toBe(false);
    expect(detach).toHaveBeenCalledTimes(1);
    held!.end();
    expect((await maskedScreenshot(page)).masked).toBe(true);
  } finally {
    held?.end();
    server.closeAllConnections();
    server.close();
    await browser.close();
  }
});
