import { replayManifestSchema } from "@corvo/qa-engine/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PageViews } from "./page-views";
import { PageRecording } from "./page-recording";
import { ReplayWriter } from "./replay-writer";
import { pageConfigSchema } from "./page-policy";
import { EventLog } from "./event-log";
import { createStageClock } from "./stage-clock";
import { animationFixture, measureScheduling } from "../scripts/background-probe";

let dir: string, origin: string, pages: PageViews, recording: PageRecording, log: EventLog;
let hits = 0;
const fixture = createServer((req, res) => {
  if (req.url === "/cached") {
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.end(String(++hits));
  }
  res.setHeader("Content-Type", "text/html");
  res.end(animationFixture);
});
beforeEach(async () => {
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "qa-context-"));
  const clock = createStageClock();
  log = new EventLog(join(dir, "events.ndjson"), clock);
  recording = new PageRecording(dir, clock);
  pages = new PageViews(
    pageConfigSchema.parse({ target: "dev", allowedOrigins: [origin] }),
    dir,
    ["alice", "bob"],
    undefined,
    recording
  );
  hits = 0;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await pages.close();
  await recording.close();
  fixture.closeAllConnections();
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});
const driver = () => ({ emit: log.append.bind(log), signal: new AbortController().signal });
const open = (view: string, actor = "alice") =>
  pages.open({ actor, view, type: "page", url: origin }, driver());

it.each([
  { headed: false, launches: 1 },
  { headed: true, launches: 2 },
])("selects the default isolation for headed=$headed", async ({ headed, launches }) => {
  pages.config.headed = headed;
  // Observe launch reservations without requiring a display server in CI.
  const launch = vi.spyOn(chromium, "launch").mockRejectedValue(new Error("Fixture launch"));
  const results = await Promise.allSettled([open("one"), open("two")]);
  expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(launch).toHaveBeenCalledTimes(launches);
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ headless: !headed }));
});

it("shares a pending launch and keeps same-origin actor data, grants, cache and downloads separate", async () => {
  const launch = vi.spyOn(chromium, "launch");
  await Promise.all([open("one"), open("two", "bob")]);
  expect(launch).toHaveBeenCalledOnce();
  const one = pages.entry("one"),
    two = pages.entry("two");
  expect(one.browser).toBe(two.browser);
  await one.page.evaluate(() => {
    localStorage.setItem("marker", "alice");
    sessionStorage.setItem("marker", "alice");
    document.cookie = "marker=alice";
  });
  await one.context.grantPermissions(["geolocation"], { origin });
  expect(
    await one.page.evaluate(
      async () => (await navigator.permissions.query({ name: "geolocation" })).state
    )
  ).toBe("granted");
  expect(
    await two.page.evaluate(async () => [
      document.cookie,
      localStorage.getItem("marker"),
      sessionStorage.getItem("marker"),
      (await navigator.permissions.query({ name: "geolocation" })).state,
    ])
  ).toEqual(["", null, null, "prompt"]);
  for (const [index, entry] of [one, two].entries()) {
    expect(await entry.page.evaluate(async () => (await fetch("/cached")).text())).toBe(
      String(index + 1)
    );
    const download = entry.page.waitForEvent("download");
    await entry.page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "data:text/plain,fixture";
      link.download = "fixture.txt";
      link.click();
    });
    await expect((await download).path()).rejects.toThrow(/acceptDownloads|canceled/i);
  }
  await pages.drivers.closeView({ view: "one" }, driver());
  expect(await two.page.title()).toBe("");
});

it.each(["canceled", "timeout"] as const)("interrupts only the %s view", async (reason) => {
  await Promise.all([open("one"), open("two")]);
  const controller = new AbortController();
  pages.config.timeoutMs = 100;
  const operation = pages.run("one", { actor: "alice", signal: controller.signal }, (page) =>
    page.waitForSelector("#never", { timeout: 0 })
  );
  const rejected = expect(operation).rejects.toMatchObject({ code: reason });
  if (reason === "canceled") controller.abort();
  await rejected;
  expect(pages.list().map((v) => v.view)).toEqual(["two"]);
  expect(await pages.entry("two").page.title()).toBe("");
});

it.each(["browser_disconnected", "context_close_timeout"] as const)(
  "retires all affected views exactly once after %s and relaunches",
  async (reason) => {
    await Promise.all([open("one"), open("two")]);
    const { browser, context } = pages.entry("one");
    if (reason === "context_close_timeout") {
      pages.config.contextCloseTimeoutMs = 50;
      vi.spyOn(context, "close").mockImplementationOnce(() => new Promise(() => {}));
      await pages.drivers.closeView({ view: "one" }, driver());
    } else {
      const session = await browser.newBrowserCDPSession();
      const { processInfo } = await session.send("SystemInfo.getProcessInfo");
      const main = processInfo.find((process) => process.type === "browser");
      if (!main || main.id <= 1) throw new Error("Missing test browser PID");
      process.kill(main.id, "SIGKILL");
    }
    await expect.poll(() => pages.list().length).toBe(0);
    expect(
      log
        .after(0)
        .filter((e) => e.kind === "view_closed")
        .map((e) => [e.view, e.reason])
        .sort()
    ).toEqual([
      ["one", reason],
      ["two", reason],
    ]);
    await Promise.all([open("one"), open("two")]);
    expect(pages.entry("one").browser).not.toBe(browser);
  }
);

it("cancels idle eviction on reuse and closes the last idle browser", async () => {
  pages.config.browserIdleMs = 150;
  await open("one");
  const { browser } = pages.entry("one");
  await pages.drivers.closeView({ view: "one" }, driver());
  expect(browser.isConnected()).toBe(true);
  await open("two");
  expect(pages.entry("two").browser).toBe(browser);
  await pages.drivers.closeView({ view: "two" }, driver());
  await expect.poll(() => browser.isConnected()).toBe(false);
});

it("delivers animation frames, timers and periodic rrweb mutations in all six contexts", async () => {
  const append = vi.spyOn(ReplayWriter.prototype, "append");
  await Promise.all(Array.from({ length: 6 }, (_, i) => open("v" + i, i < 3 ? "alice" : "bob")));
  await recording.drivers.recordStart({ views: "all" }, driver());
  const views = pages.list();
  const rates = await Promise.all(views.map((v) => measureScheduling(pages.entry(v.view).page)));
  for (const rate of rates) {
    expect(rate.fps).toBeGreaterThan(25);
    expect(rate.meanInterval).toBeLessThan(75);
  }
  for (const { view } of views) {
    const writer = append.mock.contexts.find(
      (context) => context instanceof ReplayWriter && context.view === view
    );
    expect(writer).toBeDefined();
    const batches = append.mock.calls.filter(
      ([events], i) =>
        append.mock.contexts[i] === writer &&
        events.some((event) => JSON.stringify(event.data).includes("tick-"))
    );
    expect(batches.length).toBeGreaterThan(8);
  }
}, 20000);

it("preserves isolation in the manifest when an ID reopens in a different mode", async () => {
  for (const isolation of ["context", "process"] as const) {
    await pages.open(
      { view: "reused", actor: "alice", type: "page", url: origin, isolation },
      driver()
    );
    await recording.drivers.recordStart({ views: ["reused"] }, driver());
    await pages.drivers.closeView({ view: "reused" }, driver());
  }
  const manifest = replayManifestSchema.parse(
    JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))
  );
  if (manifest.schemaVersion !== 2) throw new Error("Expected a v2 manifest");
  const [view] = manifest.views;
  expect(view!.isolation).toBe("context");
  expect(view!.segments.map((segment) => segment.isolation ?? view!.isolation)).toEqual([
    "context",
    "process",
  ]);
});
