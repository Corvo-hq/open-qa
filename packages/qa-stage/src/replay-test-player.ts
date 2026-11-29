// Test-only cache transport. Report UI and single-file packaging belong to #1013.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { replayAssetsSchema, type RrwebEvent } from "@corvo/qa-engine/protocol";

export async function offlinePlayer(dir: string, events: RrwebEvent[]) {
  const assets = replayAssetsSchema.parse(
    JSON.parse(await readFile(join(dir, "assets/index.json"), "utf8"))
  );
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1568, height: 980 },
    serviceWorkers: "block",
  });
  const misses: string[] = [];
  const hits: string[] = [];
  await context.route(/^https?:/, async (route) => {
    const url = new URL(route.request().url());
    url.hash = "";
    const asset = assets[url.href];
    if (!asset) {
      misses.push(url.href);
      await route.abort();
      return;
    }
    hits.push(url.href);
    await route.fulfill({
      body: await readFile(join(dir, "assets", asset.hash)),
      contentType: asset.mime,
    });
  });
  await context.setOffline(true);
  const page = await context.newPage();
  await page.setContent('<!doctype html><div id="replay"></div>');
  await page.addScriptTag({
    path: fileURLToPath(new URL("replay.umd.min.cjs", import.meta.resolve("@rrweb/replay"))),
  });
  // Replayer's wrapper supplies the mouse cursor; recorded scripts remain inert.
  await page.addStyleTag({
    content: await readFile(new URL("style.css", import.meta.resolve("@rrweb/replay")), "utf8"),
  });
  await page.evaluate((serialized) => {
    const events = JSON.parse(serialized) as { timestamp: number }[];
    const w = window as unknown as {
      rrwebReplay: {
        Replayer: new (events: unknown[], options: object) => { pause(time: number): void };
      };
      player: { pause(time: number): void };
    };
    w.player = new w.rrwebReplay.Replayer(events, {
      root: document.querySelector("#replay"),
      showWarning: false,
      useVirtualDom: false,
    });
    // rrweb applies seek increments strictly before the requested offset.
    w.player.pause(events.at(-1)!.timestamp - events[0]!.timestamp + 1);
  }, JSON.stringify(events));
  return { browser, context, page, misses, hits };
}
