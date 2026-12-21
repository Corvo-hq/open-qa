import { replayManifestSchema } from "@corvo/qa-engine/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromium, type Page } from "playwright";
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
let workerRequests = 0;
const fixture = createServer((req, res) => {
  if (req.url === "/sw.js") {
    workerRequests++;
    res.setHeader("Content-Type", "application/javascript");
    return res.end("self.addEventListener('activate', () => {});");
  }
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
  workerRequests = 0;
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

it("shares a pending launch within one actor and isolates view storage and permissions", async () => {
  const launch = vi.spyOn(chromium, "launch");
  await Promise.all([open("one"), open("two")]);
  expect(launch).toHaveBeenCalledOnce();
  const one = pages.entry("one"),
    two = pages.entry("two");
  expect(one.browser).toBe(two.browser);
  await one.page.evaluate(() => {
    localStorage.setItem("marker", "alice");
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
      (await navigator.permissions.query({ name: "geolocation" })).state,
    ])
  ).toEqual(["", null, "prompt"]);
  // Both fetches from the same page must reach the origin despite a cacheable response.
  const cached = () => one.page.evaluate(async () => (await fetch("/cached")).text());
  expect(await cached()).toBe("1");
  expect(await cached()).toBe("2");
  for (const entry of [one, two]) {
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

it("keeps actor clipboards independent in headless Chromium", async () => {
  await Promise.all([open("one"), open("two", "bob")]);
  const entries = [pages.entry("one"), pages.entry("two")];
  expect(entries[0]!.browser).not.toBe(entries[1]!.browser);
  for (const { page, info } of entries) {
    await page.setContent("<textarea></textarea>");
    const input = page.locator("textarea");
    await input.fill(info.actor);
    await input.press("ControlOrMeta+a");
    await input.press("ControlOrMeta+c");
  }
  for (const { page, info } of entries) {
    const input = page.locator("textarea");
    await input.fill("");
    await input.press("ControlOrMeta+v");
    expect(await input.inputValue()).toBe(info.actor);
  }
});

it("partitions IndexedDB by context and blocks service worker registration", async () => {
  await Promise.all([open("one"), open("two")]);
  const one = pages.entry("one"),
    two = pages.entry("two");
  const mark = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const req = indexedDB.open("fixture-db");
          req.onsuccess = () => {
            req.result.close();
            resolve();
          };
          req.onerror = () => reject(req.error);
        })
    );
  const marked = (page: Page) =>
    page.evaluate(async () => (await indexedDB.databases()).some((db) => db.name === "fixture-db"));
  await mark(one.page);
  expect(await marked(one.page)).toBe(true);
  expect(await marked(two.page)).toBe(false);
  for (const { page, context } of [one, two]) {
    await page.evaluate(() => navigator.serviceWorker.register("/sw.js"));
    expect(
      await page.evaluate(() =>
        navigator.serviceWorker.getRegistrations().then((list) => list.length)
      )
    ).toBe(0);
    expect(context.serviceWorkers()).toHaveLength(0);
  }
  expect(workerRequests).toBe(0);

  // An ordinary context on the same browser provides a positive control.
  const control = await one.browser.newContext();
  try {
    const first = await control.newPage(),
      second = await control.newPage();
    await first.goto(origin);
    await second.goto(origin);
    await mark(first);
    expect(await marked(second)).toBe(true);
    await first.evaluate(async () => {
      await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
    });
    expect(workerRequests).toBeGreaterThan(0);
  } finally {
    await control.close();
  }
});

it.each(["canceled", "timeout"] as const)("interrupts only the %s view", async (reason) => {
  await Promise.all([open("one"), open("two")]);
  const started = await recording.drivers.recordStart({ views: ["one", "two"] }, driver());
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
  const stops = () =>
    log
      .after(0)
      .filter((e) => e.kind === "record_stopped")
      .map((e) => e.view);
  expect(stops()).toEqual(["one"]);
  // A hook can still collect the interrupted index once, without a second stop event.
  const named = await recording.drivers.recordStop({ views: ["one"] }, driver());
  expect(named.recordings).toEqual([started.recordings[0]]);
  await expect(recording.drivers.recordStop({ views: ["one"] }, driver())).rejects.toMatchObject({
    status: 409,
    code: "not_recording",
  });
  await recording.drivers.recordStop({ views: "all" }, driver());
  expect(stops()).toEqual(["one", "two"]);
});

it.each(["browser_disconnected", "context_close_timeout"] as const)(
  "retires all affected views exactly once after %s and relaunches",
  async (reason) => {
    await Promise.all([open("one"), open("two"), open("other", "bob")]);
    await recording.drivers.recordStart({ views: ["one", "two"] }, driver());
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
    await expect.poll(() => pages.list().map((v) => v.view)).toEqual(["other"]);
    const manifest = replayManifestSchema.parse(
      JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))
    );
    for (const name of ["one", "two"]) {
      const events = log
        .after(0)
        .filter((e) => e.view === name)
        .map((e) => e.kind);
      expect(
        events.filter((kind) => kind === "record_started" || kind === "record_stopped")
      ).toEqual(["record_started", "record_stopped"]);
      const segments = manifest.views.find((v) => v.view === name)!.segments;
      expect(segments.length).toBeGreaterThan(0);
      if (reason === "browser_disconnected") {
        expect(segments.at(-1)!.missing).toContain("unflushed-tail");
      } else {
        expect(events.indexOf("record_stopped")).toBeLessThan(events.indexOf("view_closed"));
        expect(segments.flatMap((s) => s.missing)).not.toContain("unflushed-tail");
      }
    }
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

it("rejects an in-flight open while its browser is flushing peers for eviction", async () => {
  await Promise.all([open("one"), open("two")]);
  pages.config.contextCloseTimeoutMs = 50;
  vi.spyOn(pages.entry("one").context, "close").mockImplementationOnce(() => new Promise(() => {}));
  let releasePeer!: () => void;
  const flushing = new Promise<void>((resolve) => {
    releasePeer = resolve;
  });
  const closing = vi.spyOn(recording, "closing").mockImplementation(async (view) => {
    if (view === "two") await flushing;
  });
  let eviction: Promise<unknown> | undefined;
  const prepare = recording.prepare.bind(recording);
  vi.spyOn(recording, "prepare").mockImplementationOnce(async (entry, storage) => {
    await prepare(entry, storage);
    eviction = pages.drivers.closeView({ view: "one" }, driver());
    await vi.waitUntil(() => closing.mock.calls.some(([view]) => view === "two"));
  });
  try {
    await expect(open("three")).rejects.toMatchObject({ status: 410, code: "browser_closed" });
    expect(log.after(0).filter((e) => e.view === "three" && e.kind === "view_opened")).toHaveLength(
      0
    );
  } finally {
    releasePeer();
    await eviction;
  }
  await open("three");
});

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
