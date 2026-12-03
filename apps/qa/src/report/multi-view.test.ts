import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { runTime } from "@corvo/qa-replay";
import { startTestbed } from "../../testbed/server";
import { startTestStage } from "../testbed/stage";
import { generateReport } from "./generate";
import { loadReport } from "./load";

it("keeps recorded clocks within 200ms and restores scroll on backward seeks without virtual DOM", async () => {
  const cleanup: (() => Promise<unknown>)[] = [];
  try {
    const root = await mkdtemp(join(tmpdir(), "qa-multi-clock-"));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const site = await startTestbed();
    cleanup.push(() => site.close());
    const stage = await startTestStage(site.origin);
    cleanup.push(() => stage.close());
    const browser = await chromium.launch();
    cleanup.push(() => browser.close());
    const views = ["alice.one", "alice.two", "bob.web"];
    for (const view of views) {
      await stage.client.openView({
        actor: view.startsWith("bob") ? "bob" : "alice",
        view,
        type: "page",
        url: `${site.origin}/clock.html`,
      });
      await stage.client.recordStart({ views: [view] });
    }
    expect((await stage.call("web_reload", { view: "alice.two" })).result.ok).toBe(true);
    await expect
      .poll(
        async () =>
          (await stage.call("web_wait_for", { view: "alice.two", text: "Clock ready" })).result.ok,
        { timeout: 8000 }
      )
      .toBe(true);
    const snapshot = (await stage.call("view_snapshot", { view: "alice.one" })).result;
    if (!snapshot.ok) throw Error("Missing scroll snapshot");
    const scrollRef = String(snapshot.data.text)
      .split("\n")
      .find((line) => line.includes('"Scroll box"'))
      ?.match(/\[ref=([^\]]+)\]/)?.[1];
    expect(scrollRef).toBeDefined();
    expect(
      (await stage.call("web_scroll", { view: "alice.one", ref: scrollRef!, deltaY: 500 })).result
        .ok
    ).toBe(true);
    expect(
      (await stage.call("web_wait_for", { view: "alice.one", text: "Scroll ready" })).result.ok
    ).toBe(true);
    await stage.client.recordStop({ views: "all" });
    const directory = join(root, "runs/clock");
    await mkdir(directory, { recursive: true });
    await stage.client.flushArtifacts({
      destination: { type: "directory", path: join(directory, "stage") },
    });
    const events = (await stage.events()).map((e) => ({ ...e, t: e.t + 700 }));
    await writeFile(
      join(directory, "events.ndjson"),
      events.map((e) => JSON.stringify(e)).join("\n") + "\n"
    );
    const loaded = await loadReport(root, "clock");
    expect(loaded.replay.views).toHaveLength(3);
    expect(loaded.replay.views.every((v) => v.offset === 700)).toBe(true);
    expect(
      loaded.replay.views.find((v) => v.index.view === "alice.two")!.index.calibrations.length
    ).toBeGreaterThan(1);
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    const page = await context.newPage();
    await page.goto(pathToFileURL(await generateReport(root, "clock")).href);
    const scrolledView = loaded.replay.views.find((view) => view.index.view === "alice.one")!;
    const scrollEvent = Object.values(scrolledView.blocks)
      .flat()
      .find((row) => {
        const data = row.event.data;
        return (
          row.event.type === 3 &&
          data &&
          typeof data === "object" &&
          !Array.isArray(data) &&
          data.source === 3 &&
          typeof data.y === "number" &&
          data.y > 0
        );
      });
    expect(scrollEvent).toBeDefined();
    const scrollTime = runTime(scrolledView, scrollEvent!);
    const scrollTop = () =>
      page
        .locator('.view-cell[data-view="alice.one"]')
        .frameLocator("iframe")
        .locator("#scroll")
        .evaluate((element) => element.scrollTop);
    for (let pass = 0; pass < 2; pass++) {
      await page.locator("#scrubber").fill(String(scrollTime + 50));
      await expect.poll(scrollTop).toBe(500);
      await page.locator("#scrubber").fill(String(scrollTime - 100));
      await expect.poll(scrollTop).toBe(0);
    }
    const end = events.at(-1)!.t,
      start = end - 2000;
    await page.locator("#scrubber").fill(String(start));
    const clocks = () =>
      page
        .locator(".view-cell iframe")
        .evaluateAll((frames) =>
          frames.map((f) =>
            Number((f as HTMLIFrameElement).contentDocument?.querySelector("#clock")?.textContent)
          )
        );
    await expect.poll(async () => (await clocks()).filter((n) => n > 0).length).toBe(3);
    const check = (values: number[]) => {
      expect(values.every((n) => Number.isFinite(n) && n > 0)).toBe(true);
      expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(200);
    };
    check(await clocks());
    await page.locator("#play").click();
    const sampleClocks = () =>
      page.evaluate(async () => {
        const samples: number[][] = [],
          until = performance.now() + 600;
        while (performance.now() < until) {
          await new Promise(requestAnimationFrame);
          samples.push(
            [...document.querySelectorAll<HTMLIFrameElement>(".view-cell iframe")].map((f) =>
              Number(f.contentDocument?.querySelector("#clock")?.textContent)
            )
          );
        }
        return samples;
      });
    (await sampleClocks()).forEach(check);
    await page.locator("#play").click();
    await page.locator("#speed").selectOption("2");
    await page.locator("#scrubber").fill(String(start + 1000));
    check(await clocks());
    await page.locator("#scrubber").fill(String(start));
    check(await clocks());
    await page.locator("#play").click();
    (await sampleClocks()).forEach(check);
    await page.locator("#play").click();
    await page.locator("#scrubber").fill(String(start));
    await page.locator("#focus-view").click();
    expect(await page.locator(".view-cell iframe").count()).toBe(1);
    await page.locator("#view").selectOption("bob.web");
    expect(await page.locator("#report").getAttribute("data-time")).toBe(String(start));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#view").selectOption("alice.two");
    expect(await page.locator(".view-cell iframe").count()).toBe(1);
    // Stall one real rrweb clock by 500ms; the next master tick must rebuild it.
    const harness = await context.newPage();
    await harness.setContent('<div id="players"></div>');
    const bundle = await build({
      stdin: {
        contents: `
        import {ViewPlayer} from "@corvo/qa-replay/player";
        import {ReplayGroup} from "@corvo/qa-replay";
        window.correctDrift = (views, t) => {
          const players = views.map(view => {
            const root = document.createElement("div");
            document.getElementById("players").append(root);
            return new ViewPlayer(root, view);
          });
          const errors = [];
          const group = new ReplayGroup(players, index => errors.push(index));
          group.seek(t, false);
          const original = players[1].player;
          original.pause(t - players[1].firstTime - 500);
          const read = () => [...document.querySelectorAll("iframe")].map(f => Number(f.contentDocument.querySelector("#clock").textContent));
          const before = read();
          group.advance(t);
          const corrected = players[1].player !== original, after = read();
          const resumed = players[1].player;
          resumed.pause(t - players[1].firstTime - 500);
          group.advance(t);
          if (players[1].player !== resumed) throw Error("Clock correction rebuilt a playing view");
          const virtualDomDisabled = players.every(p => p.player.config.useVirtualDom === false);
          const seek = players[0].seek.bind(players[0]);
          players[0].seek = () => { throw Error("Missing recording segment"); };
          group.seek(t);
          const destroyed = players[0].player === undefined;
          players[0].seek = seek;
          group.setSpeed(2);
          group.seek(t - 100);
          const recovered = !!players[0].player && players[0].player.config.speed === 2;
          const restored = read();
          group.advance(t);
          group.destroy();
          return {before, after, corrected, virtualDomDisabled, errors, destroyed, recovered, restored};
        };`,
        resolveDir: process.cwd(),
        loader: "js",
      },
      bundle: true,
      platform: "browser",
      format: "iife",
      write: false,
      outfile: "harness.js",
    });
    for (const output of bundle.outputFiles) {
      if (output.path.endsWith(".css")) await harness.addStyleTag({ content: output.text });
      else await harness.addScriptTag({ content: output.text });
    }
    const correction = await harness.evaluate(
      ({ serialized, t }) => {
        const run = (
          window as unknown as {
            correctDrift: (
              views: unknown,
              t: number
            ) => {
              before: number[];
              after: number[];
              corrected: boolean;
              virtualDomDisabled: boolean;
              errors: number[];
              destroyed: boolean;
              recovered: boolean;
              restored: number[];
            };
          }
        ).correctDrift;
        return run(JSON.parse(serialized), t);
      },
      { serialized: JSON.stringify(loaded.replay.views), t: start + 1000 }
    );
    expect(Math.max(...correction.before) - Math.min(...correction.before)).toBeGreaterThan(200);
    expect(correction.corrected).toBe(true);
    check(correction.after);
    expect(correction.virtualDomDisabled).toBe(true);
    expect(correction.errors).toEqual([0]);
    expect(correction.destroyed).toBe(true);
    expect(correction.recovered).toBe(true);
    check(correction.restored);
    await harness.close();
    const damaged = loaded.replay.views[0];
    await writeFile(
      join(directory, "stage/views", damaged.index.view, damaged.index.blocks[0].path),
      "corrupt"
    );
    const partial = await loadReport(root, "clock");
    expect(partial.replay.views).toHaveLength(2);
    expect(partial.replay.warnings).toContain(`${damaged.index.view}: Recording unavailable.`);
    expect(partial.result).toEqual(loaded.result);
    expect(partial.events).toEqual(loaded.events);
    await page.goto(pathToFileURL(await generateReport(root, "clock")).href);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator("#scrubber").fill(String(start));
    await expect.poll(() => page.locator(".view-cell iframe").count()).toBe(2);
    expect(await page.getByText("Recording unavailable", { exact: true }).count()).toBe(1);
    await page.locator("#scrubber").fill(String(start));
    await page.locator("#play").click();
    (await sampleClocks()).forEach(check);
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}, 30000);
