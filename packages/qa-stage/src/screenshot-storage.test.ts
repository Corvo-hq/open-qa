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
