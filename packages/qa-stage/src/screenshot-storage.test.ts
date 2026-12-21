import { chromium } from "playwright";
import sharp from "sharp";
import { storageRuleCases } from "./storage-rule-cases";
import { pixelStateSecrets } from "./pixel-state-secrets";
import { readFrameStorage } from "./frame-storage";
import { maskedScreenshot, setScreenshotPolicy } from "./screenshot-mask";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { FakeStage } from "@corvo/qa-engine/testing";
import { PageViews } from "./page-views";
import { pageConfigSchema } from "./page-policy";

it.each(["9 origins", "4.5 MiB localStorage"] as const)(
  "refreshes active-frame storage without helper pages under load: %s",
  async (scenario) => {
    const fixture = createServer((_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end("<body>Shopping cart</body>");
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + (fixture.address() as AddressInfo).port;
    const origins = [origin, ...Array.from({ length: 8 }, (_, i) => "http://cart-" + i + ".test")];
    const dir = await mkdtemp(join(tmpdir(), "storage-observe-"));
    const stage = new FakeStage();
    const pages = new PageViews(
      pageConfigSchema.parse({ target: "dev", allowedOrigins: origins }),
      dir,
      ["alice"]
    );
    try {
      await pages.open(
        { actor: "alice", view: "web", type: "page", url: origin },
        { signal: new AbortController().signal, emit: stage.append.bind(stage) }
      );
      const { page, context } = pages.entry("web");
      if (scenario === "9 origins") {
        await context.route("http://cart-*.test/**", (route) =>
          route.fulfill({ contentType: "text/html", body: "<body>Shopping cart</body>" })
        );
        for (const url of origins) {
          await page.goto(url);
          await page.evaluate(() => localStorage.setItem("cart", "Wireless keyboard"));
        }
      } else {
        await page.evaluate(() => localStorage.setItem("cart", "x".repeat(4.5 * 1024 * 1024)));
      }
      const storage = vi.spyOn(context, "storageState");
      const observe = () => pages.observe("web", { actor: "alice" });
      const cookies = context.cookies.bind(context);
      vi.spyOn(context, "cookies").mockImplementationOnce(async () => {
        await page.evaluate(() => window.open("about:blank") !== null);
        return cookies();
      });
      const popup = context.waitForEvent("page");
      await observe();
      await expect.poll(() => context.pages().length).toBe(1);
      expect((await popup).isClosed()).toBe(true);
      const durations: number[] = [];
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        expect((await observe()).shotMasked).toBe(true);
        durations.push(performance.now() - start);
      }
      durations.sort((a, b) => a - b);
      console.log(
        "observe " +
          scenario +
          " n=20 p50=" +
          durations[9]!.toFixed(1) +
          "ms p95=" +
          durations[18]!.toFixed(1) +
          "ms"
      );
      expect(storage).not.toHaveBeenCalled();
    } finally {
      await pages.close();
      fixture.closeAllConnections();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000
);

it("checks each storage rule against rendered pixels and its verification flag", async () => {
  const fixture = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<body></body>");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const port = (fixture.address() as AddressInfo).port;
  const origin = "http://127.0.0.1:" + port;
  const login = "http://localhost:" + port;
  // Each row needs a fresh registry: earlier tokens must not mask later controls.
  const browser = await chromium.launch();
  try {
    for (const r of storageRuleCases) {
      const context = await browser.newContext({ viewport: { width: 700, height: 160 } });
      try {
        const page = await context.newPage();
        const registered = new Set<string>();
        const remember = (entries: { name: string; value: string }[], cookie = false) => {
          for (const { name, value } of entries)
            for (const secret of pixelStateSecrets(name, value, cookie)) registered.add(secret);
        };
        setScreenshotPolicy(page, registered, [], async (session) => {
          remember(await context.cookies(), true);
          const storageSession = ["fallback", "storageFailure"].includes(r.source)
            ? {
                send: async () => {
                  throw new Error("Unsupported domain");
                },
              }
            : session;
          await readFrameStorage(page, storageSession, remember);
        });
        await page.goto(origin);
        if (r.source === "configured")
          for (const value of pixelStateSecrets("", r.value, false, true)) registered.add(value);
        if (r.source === "departed") await page.goto(login);
        if (
          ["storage", "departed", "shadowStorage", "shadowEntries", "fallback"].includes(r.source)
        )
          await page.evaluate(({ name, value }) => localStorage.setItem(name, value), r);
        if (r.source === "departed") await page.goto(origin);
        if (r.source === "cookie" || r.source === "httpOnly")
          await context.addCookies([
            { name: r.name, value: r.value, url: origin, httpOnly: r.source === "httpOnly" },
          ]);
        await page.evaluate(({ shown }) => {
          document.body.style.cssText =
            "margin:0;background:white;color:red;font:18px/32px monospace";
          document.body.textContent = shown;
        }, r);
        if (["sandbox", "blocked", "dataFrame"].includes(r.source)) {
          if (r.source === "blocked")
            await context.route("**/blocked", (route) => route.abort("blockedbyclient"));
          await page.evaluate(async (source) => {
            const iframe = document.createElement("iframe");
            iframe.style.cssText = "display:block;width:80px;height:40px";
            if (source === "sandbox") {
              iframe.sandbox.add("allow-scripts");
              iframe.srcdoc = "sandbox";
            } else iframe.src = source === "blocked" ? "/blocked" : "data:text/html,fixture";
            await new Promise<void>((resolve) => {
              iframe.onload = iframe.onerror = () => resolve();
              document.body.append(iframe);
            });
          }, r.source);
        }
        if (r.source === "storageFailure")
          await page.evaluate(() => {
            Object.defineProperty(window, "localStorage", {
              get() {
                throw new Error("Unavailable");
              },
            });
          });
        if (r.source === "childOrigin") {
          await page.evaluate(async (url) => {
            const frame = document.createElement("iframe");
            frame.style.cssText = "display:block;width:80px;height:40px";
            frame.src = url;
            await new Promise<void>((resolve) => {
              frame.onload = () => resolve();
              document.body.append(frame);
            });
          }, login);
          await page
            .frame({ url: login + "/" })!
            .evaluate(({ name, value }) => localStorage.setItem(name, value), r);
        }
        if (r.source === "shadowStorage")
          await page.evaluate(() => {
            Object.defineProperty(window, "localStorage", { value: {} });
          });
        if (r.source === "shadowEntries")
          await page.evaluate(() => {
            Object.entries = () => [];
          });
        if (r.source === "failed")
          vi.spyOn(context, "cookies").mockRejectedValue(new Error("Unavailable"));
        const shot = await maskedScreenshot(page, { verifyPoint: { x: 650, y: 120 } });
        expect(shot.masked, r.label).toBe(r.verified);
        expect(shot.pointVerified, r.label).toBe(r.verified);
        const rgb = await sharp(shot.buffer)
          .extract({ left: 0, top: 0, width: 700, height: 32 })
          .removeAlpha()
          .raw()
          .toBuffer();
        const ink = rgb.some((red, i) => i % 3 === 0 && red > rgb[i + 1]!);
        expect(ink, r.label).toBe(!r.mask);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
}, 90_000);
