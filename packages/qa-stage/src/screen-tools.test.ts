import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { inject, afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeClock, FakeStage } from "@corvo/qa-engine/testing";
import type { JsonObject, RunEvent } from "@corvo/qa-engine/protocol";
import { PageViews } from "./page-views";
import { maskedScreenshot } from "./screenshot-mask";
import { pixelTarget, saveTargetCrop } from "./page-pixels";
import { pageConfigSchema } from "./page-policy";
import { ToolGateway } from "./tool-gateway";

let pages: PageViews;
let dir: string;
let gateway: ToolGateway;
let events: RunEvent[];
const fixture = createServer((_req, res) => res.end("<body></body>"));
const names = [
  "screen_click",
  "screen_double_click",
  "screen_drag",
  "screen_type",
  "screen_key",
  "screen_scroll",
  "view_screenshot",
  "web_scroll",
  "web_click",
  "view_snapshot",
  "view_text",
];
let call: (name: string, args?: JsonObject) => ReturnType<ToolGateway["call"]>;
beforeEach(async () => {
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "screen-tools-"));
  pages = new PageViews(
    pageConfigSchema.parse({
      isolation: inject("isolation"),
      target: "dev",
      allowedOrigins: [origin],
    }),
    dir,
    ["alice"]
  );
  const log = new FakeStage();
  const emit = log.append.bind(log);
  await pages.open(
    {
      actor: "alice",
      view: "web",
      type: "page",
      url: origin,
      viewport: { width: 3136, height: 1960 },
    },
    { emit, signal: new AbortController().signal }
  );
  events = [];
  gateway = new ToolGateway({
    clock: new FakeClock(),
    surfaces: [pages.surface],
    permissions: { alice: names },
  });
  call = (name, args = {}) =>
    gateway.call(
      {
        actor: "alice",
        emit: (input) => {
          const event = emit({ ...input, by: "agent", actor: "alice" });
          events.push(event);
          return event;
        },
      },
      name,
      { view: "web", ...args }
    );
});
afterEach(async () => {
  await pages?.close();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { recursive: true, force: true });
});

it("refreshes browser state for captures and downgrades coverage when the read fails", async () => {
  const page = pages.entry("web").page;
  await page.setViewportSize({ width: 400, height: 160 });
  await page.evaluate(() => {
    localStorage.setItem("session", "synthetic-late-storage");
    document.cookie = "session=synthetic-late-cookie";
    document.body.style.cssText = "margin:0;font:18px/30px monospace;color:red;background:white";
    document.body.innerHTML = "<div>synthetic-late-storage</div><div>synthetic-late-cookie</div>";
  });
  const capture = vi.spyOn(page, "screenshot");
  const first = await pages.screenshot("web", { actor: "alice" });
  expect(capture).toHaveBeenCalledTimes(1);
  expect(first.masked).toBe(true);
  for (const top of [5, 35]) {
    const pixels = await sharp(Buffer.from(first.data, "base64"))
      .extract({ left: 0, top, width: 120, height: 12 })
      .removeAlpha()
      .raw()
      .toBuffer();
    expect(pixels.every((channel) => channel === 0)).toBe(true);
  }
  await page.evaluate(() => {
    localStorage.setItem("session", "synthetic-rotated-storage");
    document.body.textContent = "synthetic-rotated-storage";
  });
  const crop = await saveTargetCrop(page, pixelTarget(page, 15, 15), dir, { actor: "alice" });
  expect(crop.cropMasked).toBe(true);
  const sample = await sharp(await readFile(join(dir, crop.crop)))
    .extract({ left: 0, top: 5, width: 80, height: 12 })
    .removeAlpha()
    .raw()
    .toBuffer();
  expect(sample.every((channel) => channel === 0)).toBe(true);
  await page.evaluate(() => localStorage.setItem("cart", "Wireless keyboard"));
  await maskedScreenshot(page);
  await page.evaluate(() => localStorage.removeItem("cart"));
  expect(pages.redactEvidence("Wireless keyboard")).toBe("Wireless keyboard");
  vi.spyOn(page.context(), "cookies").mockRejectedValue(new Error("synthetic read failure"));
  expect(await maskedScreenshot(page, { verifyPoint: { x: 300, y: 100 } })).toMatchObject({
    masked: false,
    pointVerified: false,
  });
});
it.each([true, false])(
  "only retries a capture when a newly stored token is visible (%s)",
  async (visible) => {
    const page = pages.entry("web").page;
    await page.setViewportSize({ width: 400, height: 160 });
    await page.setContent(
      '<body style="margin:0;background:white;font:20px monospace;color:red">' +
        (visible ? "synthetic-mid-capture" : "Cart total") +
        "</body>"
    );
    const screenshot = page.screenshot.bind(page);
    const capture = vi.spyOn(page, "screenshot").mockImplementationOnce(async (options) => {
      const png = await screenshot(options);
      await page.evaluate(() => localStorage.setItem("accessToken", "synthetic-mid-capture"));
      return png;
    });
    const shot = await maskedScreenshot(page);
    expect(capture).toHaveBeenCalledTimes(visible ? 2 : 1);
    expect(shot.masked).toBe(true);
    if (visible) {
      const pixels = await sharp(shot.buffer)
        .extract({ left: 0, top: 0, width: 100, height: 18 })
        .removeAlpha()
        .raw()
        .toBuffer();
      expect(pixels.every((channel) => channel === 0)).toBe(true);
    }
  }
);

it("uses the masked raster for persisted action evidence, the pixel tool and assessment images", async () => {
  const page = pages.entry("web").page;
  await page.setViewportSize({ width: 400, height: 300 });
  await page.setContent(
    '<body style="margin:0;background:white"><input type="text" value="synthetic passcode" style="width:200px;height:60px;background:lime"></body>'
  );
  gateway.setStep({ actor: "alice", step: "login", level: "pixel" });
  const result = await call("view_screenshot");
  const event = events.at(-1)!;
  if (event.kind !== "action") throw new Error("Missing action event");
  expect(event).toMatchObject({ beforeShotMasked: true, shotMasked: true });
  const { screenshots } = await gateway.captureEvidence(
    { actor: "alice", step: "login", screenshots: true },
    {
      signal: new AbortController().signal,
      emit: (event) => ({ ...event, seq: 1, t: 0 }) as RunEvent,
    }
  );
  expect(screenshots?.[0]).toMatchObject({ shotMasked: true, image: { mimeType: "image/jpeg" } });
  for (const image of [
    Buffer.from(result.image!.data, "base64"),
    await readFile(join(dir, event.beforeShot!)),
    await readFile(join(dir, event.shot!)),
    Buffer.from(screenshots![0]!.image!.data, "base64"),
  ]) {
    const sample = (left: number, top: number) =>
      sharp(image).extract({ left, top, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    // Assessment evidence uses lossy JPEG compression.
    expect(Math.max(...(await sample(100, 30)))).toBeLessThanOrEqual(2);
    expect(Math.min(...(await sample(300, 200)))).toBeGreaterThanOrEqual(253);
  }
});
it("clicks a canvas in image coordinates, records the mapping and saves a target crop", async () => {
  const page = pages.entry("web").page;
  await page.setContent(`<style>body{margin:0}</style><canvas width=1000 height=800></canvas><script>
    const c=document.querySelector('canvas'); const ctx=c.getContext('2d'); ctx.fillStyle='red';ctx.fillRect(600,400,100,80);
    window.hits=0;window.moves=[];c.onmousemove=e=>window.moves.push([e.clientX,e.clientY]);
    c.onclick=e=>{if(e.clientX>=600&&e.clientX<700&&e.clientY>=400&&e.clientY<480)window.hits++};
  </script>`);
  const shot = await call("view_screenshot");
  expect(events.at(-1)).toMatchObject({ beforeShotMasked: false, shotMasked: false });
  expect(shot).toMatchObject({
    ok: true,
    data: {
      viewport: { width: 3136, height: 1960 },
      image: { width: 1568, height: 980 },
      scale: { x: 0.5, y: 0.5 },
    },
  });
  expect(await sharp(Buffer.from(shot.image!.data, "base64")).metadata()).toMatchObject({
    width: 1568,
    height: 980,
  });
  expect(await call("screen_click", { x: 325, y: 220 })).toMatchObject({ ok: true });
  expect(await page.evaluate("window.hits")).toBe(1);
  expect(((await page.evaluate("window.moves")) as unknown[]).length).toBeGreaterThan(2);
  const action = events.at(-1)!;
  expect(action).toMatchObject({
    kind: "action",
    target: {
      layer: "pixel",
      x: 325,
      y: 220,
      point: { x: 650, y: 440 },
      scale: { x: 0.5, y: 0.5 },
    },
  });
  if (action.kind !== "action" || action.target?.layer !== "pixel")
    throw new Error("Missing pixel target");
  const crop = await sharp(await readFile(join(dir, action.target.crop!))).metadata();
  expect(crop.width).toBeLessThanOrEqual(96);
  expect(crop.height).toBeLessThanOrEqual(96);
});

it("supports double click, drag, typing, key chords and scrolling without DOM output", async () => {
  const page = pages.entry("web").page;
  await page.setContent(`<style>body{margin:0;height:4000px}input{position:absolute;left:100px;top:100px}</style><input><script>
    window.doubles=0;window.drags=0;document.ondblclick=()=>window.doubles++;
    document.onmousemove=e=>{if(e.buttons===1)window.drags++};
  </script>`);
  for (const [name, args] of [
    ["screen_double_click", { x: 60, y: 55 }],
    ["screen_type", { text: "hello 世界" }],
    ["screen_key", { key: "ControlOrMeta+A" }],
    ["screen_type", { text: "replacement" }],
    ["screen_drag", { from: [300, 300], to: [450, 300] }],
    ["screen_scroll", { x: 500, y: 400, deltaY: 200, deltaX: 0 }],
  ] as [string, JsonObject][]) {
    const result = await call(name, args);
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).not.toMatch(/snapshot|replacement|hello/);
  }
  expect(await page.locator("input").inputValue()).toBe("replacement");
  expect(await page.evaluate("window.doubles")).toBe(1);
  expect(await page.evaluate("window.drags")).toBeGreaterThan(2);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
}, 20000);

it("types ASCII with key events and preserves mixed Unicode text order", async () => {
  const page = pages.entry("web").page;
  await page.setContent(`<input><script>
    window.keys=[];window.inputs=[];
    document.onkeydown=e=>window.keys.push(['down',e.key]);
    document.onkeyup=e=>window.keys.push(['up',e.key]);
    document.oninput=e=>window.inputs.push(e.target.value);
  </script>`);
  await page.locator("input").focus();
  expect(await call("screen_type", { text: "ab世界CD😀!" })).toMatchObject({ ok: true });
  expect(await page.locator("input").inputValue()).toBe("ab世界CD😀!");
  expect(await page.evaluate("window.keys")).toEqual(
    [..."abCD!"].flatMap((key) => [
      ["down", key],
      ["up", key],
    ])
  );
  expect(await page.evaluate("window.inputs")).toEqual([
    "a",
    "ab",
    "ab世界",
    "ab世界C",
    "ab世界CD",
    "ab世界CD😀",
    "ab世界CD😀!",
  ]);
});

it.each([false, true])(
  "types and presses keys without pointer evidence or fresh coordinates (previous screenshot: %s)",
  async (previousScreenshot) => {
    const page = pages.entry("web").page;
    await page.setContent("<input>");
    await page.locator("input").focus();
    if (previousScreenshot) await call("view_screenshot");
    await page.setViewportSize({ width: 800, height: 600 });
    const screenshot = vi.spyOn(page, "screenshot");
    for (const [name, args] of [
      ["screen_type", { text: "typed" }],
      ["screen_key", { key: "Backspace" }],
    ] as [string, JsonObject][]) {
      expect(await call(name, args)).toMatchObject({ ok: true });
      expect(events.at(-1)).toHaveProperty("target", { layer: "semantic", role: "textbox" });
    }
    expect(await page.locator("input").inputValue()).toBe("type");
    expect(screenshot.mock.calls.some(([options]) => options?.clip)).toBe(false);
  }
);

it.each(["screen_click", "screen_drag"])(
  "retains the target and saved crop when %s fails after moving",
  async (tool) => {
    const page = pages.entry("web").page;
    const move = page.mouse.move.bind(page.mouse);
    const up = vi.spyOn(page.mouse, "up");
    if (tool === "screen_click")
      vi.spyOn(page.mouse, "click").mockRejectedValueOnce(new Error("Pointer action failed"));
    else
      vi.spyOn(page.mouse, "move")
        .mockImplementationOnce(move)
        .mockImplementationOnce(async (x, y, options) => {
          await move((x + 200) / 2, y, options);
          throw new Error("Drag interrupted");
        });
    const args: JsonObject =
      tool === "screen_drag" ? { from: [100, 100], to: [300, 100] } : { x: 100, y: 100 };
    expect(await call(tool, args)).toMatchObject({
      ok: false,
      error: { code: "screen_action_failed" },
    });
    const action = events.at(-1)!;
    expect(action).toMatchObject({
      ok: false,
      target: { layer: "pixel", x: 100, y: 100, point: { x: 200, y: 200 } },
    });
    if (action.kind !== "action" || action.target?.layer !== "pixel")
      throw new Error("Missing failed pixel target");
    expect(await sharp(await readFile(join(dir, action.target.crop!))).metadata()).toMatchObject({
      width: 96,
      height: 96,
    });
    if (tool === "screen_drag") {
      expect(up).toHaveBeenCalledOnce();
      expect(action.target.path).toEqual([{ x: 100, y: 100, t: 0 }]);
    }
  }
);

it("retains pointer evidence when the view closes during an action", async () => {
  const page = pages.entry("web").page;
  vi.spyOn(page.mouse, "click").mockImplementationOnce(async () => {
    await page.close();
    throw new Error("View disconnected");
  });
  expect(await call("screen_click", { x: 100, y: 100 })).toMatchObject({
    ok: false,
    error: { code: "browser_closed" },
  });
  const action = events.at(-1)!;
  expect(action).toMatchObject({ target: { layer: "pixel", x: 100, y: 100 } });
  if (action.kind !== "action" || action.target?.layer !== "pixel")
    throw new Error("Missing failed pixel target");
  expect(await readFile(join(dir, action.target.crop!))).not.toHaveLength(0);
});

it("rejects invalid, out-of-image and stale screenshot coordinates before mutation", async () => {
  const page = pages.entry("web").page;
  await call("view_screenshot");
  const click = vi.spyOn(page.mouse, "click");
  for (const args of [
    { x: -1, y: 0 },
    { x: 1568, y: 0 },
    { x: 0, y: 980 },
    { x: NaN, y: 0 },
  ])
    expect(await call("screen_click", args)).toMatchObject({ ok: false });
  await page.setViewportSize({ width: 800, height: 600 });
  expect(await call("screen_click", { x: 10, y: 10 })).toMatchObject({ ok: false });
  expect(click).not.toHaveBeenCalled();
});

it("keeps the default viewport unscaled and preserves rounding for other aspect ratios", async () => {
  const page = pages.entry("web").page;
  await page.setViewportSize({ width: 1568, height: 980 });
  expect(await call("view_screenshot")).toMatchObject({
    ok: true,
    data: { image: { width: 1568, height: 980 }, scale: { x: 1, y: 1 } },
  });
  await page.setViewportSize({ width: 2000, height: 1001 });
  expect(await call("view_screenshot")).toMatchObject({
    ok: true,
    data: { image: { width: 1568, height: 785 }, scale: { x: 1568 / 2000, y: 785 / 1001 } },
  });
  expect(await call("screen_click", { x: 784, y: 392.5 })).toMatchObject({ ok: true });
  expect(events.at(-1)).toMatchObject({
    target: { point: { x: 1000, y: 500.5 } },
  });
});

it("keeps a completed click successful if crop writing fails and never repeats it", async () => {
  const page = pages.entry("web").page;
  await page.setContent(`<button onclick="window.hits=(window.hits||0)+1">Go</button>`);
  await call("view_screenshot");
  await rm(join(dir, "shots"), { recursive: true, force: true });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(join(dir, "shots"), "blocked");
  vi.spyOn(pages, "observe").mockResolvedValue({
    shot: "shots/before.png",
    fingerprint: "",
    thumbnail: new Uint8Array([0]),
  });
  const result = await call("screen_click", { x: 15, y: 10 });
  expect(result).toMatchObject({ ok: true, data: { cropError: "crop_unavailable" } });
  expect(await page.evaluate("window.hits")).toBe(1);
});

it.each([true, false])(
  "returns the fallback image verification (%s) without guessing a click",
  async (verified) => {
    await pages
      .entry("web")
      .page.setContent(
        `<body style='margin:0'>No scrolling${verified ? "" : "<canvas width=20 height=20></canvas>"}</body>`
      );
    const result = await call("web_scroll", { deltaY: 200 });
    expect(result).toMatchObject({ ok: false, error: { code: "pixel_fallback_required" } });
    expect(result.image).toBeDefined();
    expect(result.imageMasked).toBe(verified);
    expect(events.at(-1)).not.toMatchObject({ target: { layer: "pixel" } });
    expect(await call("screen_click", { x: 10, y: 10 })).toMatchObject({ ok: true });
  }
);

it("reports semantic-only verification failure without a pixel handoff or extra screenshot", async () => {
  const page = pages.entry("web").page;
  await page.setContent("<body style='margin:0'>No scrolling</body>");
  gateway.setStep({ actor: "alice", step: "semantic-scroll", level: "semantic" });
  const screenshot = vi.spyOn(page, "screenshot");
  const result = await call("web_scroll", { deltaY: 200 });
  expect(result).toMatchObject({
    ok: false,
    error: {
      code: "verification_failed",
      message: "Semantic verification failed after two attempts",
    },
  });
  expect(result.image).toBeUndefined();
  expect(events.at(-1)).toMatchObject({ step: "semantic-scroll", ok: false });
  expect(screenshot.mock.calls.some(([options]) => options?.scale === "css")).toBe(false);
});

it("rejects an off-screen drag endpoint while preparing the arm", async () => {
  const drag = pages.surface.tools.find((command) => command.name === "screen_drag")!;
  await expect(
    drag.captureTarget!({ from: [10, 10], to: [5000, 10] }, { actor: "alice", view: "web" })
  ).rejects.toThrow("Coordinates are outside the screenshot");
});
