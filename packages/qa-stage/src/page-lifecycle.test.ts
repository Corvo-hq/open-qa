import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inject, afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeClock, FakeStage } from "@corvo/qa-engine/testing";
import { chromium } from "playwright";
import { PageViews, MAX_PAGE_VIEWS_PER_ACTOR, MAX_PAGE_VIEWS_PER_STAGE } from "./page-views";
import { pageConfigSchema } from "./page-policy";
import { ToolGateway } from "./tool-gateway";
import type { PixelFallback } from "./web-tools";

let pages: PageViews;
let dir: string;
let origin: string;
const fixture = createServer((_req, res) =>
  res.end('<button>Top</button><div style="height:2000px"></div><button>Bottom</button>')
);
beforeEach(async () => {
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "page-lifecycle-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await pages?.close();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { force: true, recursive: true });
});
function create(fallback?: PixelFallback) {
  pages = new PageViews(
    pageConfigSchema.parse({
      isolation: inject("isolation"),
      target: "dev",
      allowedOrigins: [origin],
      timeoutMs: 5000,
    }),
    dir,
    ["alice", "bob", "charlie"],
    fallback
  );
  const log = new FakeStage();
  const emit = log.append.bind(log);
  const context = { emit, signal: new AbortController().signal };
  const request = { actor: "alice", view: "web", type: "page" as const, url: origin };
  return { log, emit, context, request };
}

it("keys page path identities per stage and ignores query strings", async () => {
  create();
  const path = origin + "/private";
  const digest = pages.pagePathHash(path);
  expect(pages.pagePathHash(path + "?a=1#section")).toBe(digest);
  expect(pages.pagePathHash(path + "-other")).not.toBe(digest);
  await pages.close();
  create();
  expect(pages.pagePathHash(path)).not.toBe(digest);
});

it("records the pixel layer only when the fallback actually runs after two failed scroll attempts", async () => {
  const fallback: PixelFallback = {
    execute: vi.fn<PixelFallback["execute"]>(async (_action, page) => {
      await page.mouse.move(400, 400);
      await page.mouse.wheel(0, 3000);
      return {
        data: {},
        target: {
          layer: "pixel",
          x: 400,
          y: 400,
          viewport: { width: 1568, height: 980 },
          image: { width: 1568, height: 980 },
        },
      };
    }),
  };
  const { emit, context, request, log } = create(fallback);
  await pages.open(request, context);
  const page = pages.entry("web").page;
  const snapshot = await page.ariaSnapshot({ mode: "ai" });
  const ref = snapshot
    .split("\n")
    .find((line) => line.includes('"Bottom"'))!
    .match(/ref=([^\]]+)/)![1]!;
  const scroll = vi.spyOn(pages, "snapshot");
  const gateway = new ToolGateway({
    clock: new FakeClock(),
    surfaces: [pages.surface],
    permissions: { alice: ["web_scroll"] },
    currentStep: () => "find-bottom",
  });
  const result = await gateway.call(
    { actor: "alice", emit: (event) => emit({ ...event, by: "agent", actor: "alice" }) },
    "web_scroll",
    { view: "web", deltaY: -100, targetRef: ref }
  );
  expect(result.ok).toBe(true);
  expect(fallback.execute).toHaveBeenCalledOnce();
  expect(scroll.mock.calls.length).toBeGreaterThanOrEqual(4);
  const events = [];
  for await (const event of log.events(0)) events.push(event);
  expect(events.at(-1)).toMatchObject({
    kind: "action",
    step: "find-bottom",
    target: { layer: "pixel", x: 400, y: 400 },
  });
});

it("rejects duplicate opens and closes all isolated contexts on shutdown", async () => {
  const { context, request } = create();
  const first = pages.open(request, context);
  await expect(pages.open(request, context)).rejects.toThrow("View already exists");
  await first;
  await pages.open({ ...request, actor: "bob", view: "other" }, context);
  const one = pages.entry("web");
  const two = pages.entry("other");
  expect(one.browser).not.toBe(two.browser);
  expect(one.context).not.toBe(two.context);
  await one.context.addCookies([{ name: "isolated", value: "yes", url: origin }]);
  expect(await two.context.cookies()).toEqual([]);
  await pages.close();
  expect(one.browser.isConnected()).toBe(false);
  expect(two.browser.isConnected()).toBe(false);
  expect(pages.list()).toEqual([]);
});

it("closes the affected context before releasing a canceled operation", async () => {
  const { context, request } = create();
  await pages.open(request, context);
  const controller = new AbortController();
  const browser = pages.entry("web").browser;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = pages.run("web", { actor: "alice", signal: controller.signal }, async (page) => {
    started();
    return page.evaluate(() => new Promise<void>(() => {}));
  });
  const rejected = expect(pending).rejects.toThrow();
  await ready;
  controller.abort();
  await rejected;
  expect(browser.isConnected()).toBe(inject("isolation") === "context");
  expect(pages.list()).toEqual([]);
  pages.config.timeoutMs = 5000;
  await pages.open(request, context);
  expect(pages.list()).toHaveLength(1);
});

it("rejects invalid storageState without disclosing the supplied credential", async () => {
  const { request, context } = create();
  await expect(
    pages.open({ ...request, storageState: { cookies: "private-token" } }, context)
  ).rejects.toThrow("Invalid browser storage state");
  expect(pages.list()).toEqual([]);
});

it("terminates a hung operation at its deadline", async () => {
  const { context, request } = create();
  await pages.open(request, context);
  pages.config.timeoutMs = 100;
  const browser = pages.entry("web").browser;
  await expect(
    pages.run("web", { actor: "alice" }, (page) => page.evaluate(() => new Promise<void>(() => {})))
  ).rejects.toThrow();
  expect(browser.isConnected()).toBe(inject("isolation") === "context");
  expect(pages.list()).toEqual([]);
  pages.config.timeoutMs = 5000;
  await pages.open(request, context);
  expect(pages.list()).toHaveLength(1);
}, 10000);

it("reclaims disconnected views and emits exactly one close event per view lifetime", async () => {
  const { context, request, log } = create();
  await pages.open({ ...request, url: `${origin}/?token=private-query#private-fragment` }, context);
  const old = pages.entry("web").browser;
  await old.close();
  expect(pages.list()).toEqual([]);
  pages.config.timeoutMs = 5000;
  await pages.open(request, context);
  // Closing the previous browser again must not retire its replacement.
  await old.close();
  expect(pages.list()).toHaveLength(1);
  await pages.drivers.closeView({ view: "web" }, context);
  expect(pages.list()).toEqual([]);
  const events = [];
  for await (const event of log.events(0)) events.push(event);
  expect(events.filter((event) => event.kind === "view_closed")).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain("private-query");
  expect(JSON.stringify(events)).not.toContain("private-fragment");
});

it("reserves both actor and stage capacity before concurrent launches and releases failed opens", async () => {
  const { context, request } = create();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubEnv("QA_STAGE_CONFIG", "fake-stage-token");
  vi.stubEnv("NODE_EXTRA_CA_CERTS", "/private-ca.pem");
  vi.stubEnv("WAYLAND_DISPLAY", "test-wayland");
  vi.stubEnv("XDG_RUNTIME_DIR", "/test-runtime");
  const launch = vi.spyOn(chromium, "launch").mockImplementation(async () => {
    await pending;
    throw new Error("fixture launch failure");
  });
  const opens = Array.from({ length: MAX_PAGE_VIEWS_PER_ACTOR }, (_, i) =>
    pages.open({ ...request, view: `alice-${i}` }, context)
  );
  const settledAlice = Promise.allSettled(opens);
  await expect(pages.open({ ...request, view: "excess-actor" }, context)).rejects.toMatchObject({
    code: "view_limit",
  });
  const others = Array.from(
    { length: MAX_PAGE_VIEWS_PER_STAGE - MAX_PAGE_VIEWS_PER_ACTOR },
    (_, i) => pages.open({ ...request, actor: "bob", view: `bob-${i}` }, context)
  );
  const settledOthers = Promise.allSettled(others);
  await expect(
    pages.open({ ...request, actor: "charlie", view: "excess-stage" }, context)
  ).rejects.toMatchObject({ code: "view_limit" });
  expect(launch).toHaveBeenCalledTimes(
    inject("isolation") === "context" ? 2 : MAX_PAGE_VIEWS_PER_STAGE
  );
  expect(launch.mock.calls[0]![0]!.env).not.toHaveProperty("QA_STAGE_CONFIG");
  expect(launch.mock.calls[0]![0]!.env).not.toHaveProperty("NODE_EXTRA_CA_CERTS");
  expect(launch.mock.calls[0]![0]!.env).toMatchObject({
    WAYLAND_DISPLAY: "test-wayland",
    XDG_RUNTIME_DIR: "/test-runtime",
  });
  release();
  await Promise.all([settledAlice, settledOthers]);
  vi.unstubAllEnvs();
  launch.mockRestore();
  await pages.open(request, context);
  expect(pages.list()).toHaveLength(1);
});
