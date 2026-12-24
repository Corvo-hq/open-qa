import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inject, afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeClock, FakeStage } from "@corvo/qa-engine/testing";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import { PageViews } from "./page-views";
import { pageConfigSchema } from "./page-policy";
import { ToolGateway } from "./tool-gateway";
import { MAX_TOOL_TEXT_CHARS } from "./tool-limits";
import type { PixelFallback } from "./web-tools";

let pages: PageViews;
let dir: string;
let origin: string;
let writes: number;
let actionController: AbortController;
const fixture = createServer((req, res) => {
  if (req.url === "/hang") return;
  if (req.url === "/write") writes++;
  res.end("<body></body>");
});
const fallback: PixelFallback = {
  execute: vi.fn(async () => ({
    data: {},
    target: {
      layer: "pixel" as const,
      x: 1,
      y: 1,
      viewport: { width: 1568, height: 980 },
      image: { width: 1568, height: 980 },
    },
  })),
};
let call: (tool: string, args?: JsonObject) => ReturnType<ToolGateway["call"]>;
beforeEach(async () => {
  writes = 0;
  actionController = new AbortController();
  vi.mocked(fallback.execute).mockClear();
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "page-actions-"));
  pages = new PageViews(
    pageConfigSchema.parse({
      isolation: inject("isolation"),
      target: "dev",
      allowedOrigins: [origin],
      timeoutMs: 5000,
    }),
    dir,
    ["alice"],
    fallback
  );
  const log = new FakeStage();
  const emit = log.append.bind(log);
  await pages.open(
    { actor: "alice", view: "web", type: "page", url: origin },
    { emit, signal: new AbortController().signal }
  );
  const gateway = new ToolGateway({
    clock: new FakeClock(),
    surfaces: [pages.surface],
    permissions: {
      alice: ["web_click", "web_scroll", "web_goto", "web_wait_for", "view_snapshot"],
    },
  });
  call = (tool, args = {}) =>
    gateway.call(
      {
        actor: "alice",
        signal: actionController.signal,
        emit: (event) => emit({ ...event, by: "agent", actor: "alice" }),
      },
      tool,
      { view: "web", ...args }
    );
});
afterEach(async () => {
  await pages?.close();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { force: true, recursive: true });
});
async function ref(name: string) {
  const snapshot = await pages.snapshot("web", { actor: "alice" });
  return snapshot
    .split("\n")
    .find((line) => line.includes(`"${name}"`))!
    .match(/ref=([^\]]+)/)![1]!;
}

it.each(["this.hidden=true", "this.style.position='absolute';this.style.top='3000px'"])(
  "does not retry or fail a completed click when its target changes: %s",
  async (change) => {
    await pages
      .entry("web")
      .page.setContent(
        `<button onclick="fetch('/write',{method:'POST'});${change}">Submit</button>`
      );
    const result = await call("web_click", { ref: await ref("Submit") });
    await expect.poll(() => writes).toBe(1);
    expect(result).toMatchObject({ ok: true });
    expect(fallback.execute).not.toHaveBeenCalled();
  }
);

it("truncates a large post-click snapshot and initial view_snapshot without losing the completed action", async () => {
  const page = pages.entry("web").page;
  await page.setContent(
    `<button onclick="fetch('/write',{method:'POST'});document.body.insertAdjacentHTML('beforeend',Array.from({length:2500},(_,i)=>'<a href=/item>'+i+' item</a>').join(''))">Expand</button>`
  );
  const result = await call("web_click", { ref: await ref("Expand") });
  await expect.poll(() => writes).toBe(1);
  expect(result).toMatchObject({ ok: true, data: { truncated: true } });
  if (!result.ok) throw new Error("Expected completed click");
  expect(String(result.data.snapshot).length).toBeLessThanOrEqual(MAX_TOOL_TEXT_CHARS);
  expect(fallback.execute).not.toHaveBeenCalled();
  const snapshot = await call("view_snapshot");
  expect(snapshot).toMatchObject({ ok: true, data: { truncated: true } });
  if (snapshot.ok)
    expect(String(snapshot.data.text).length).toBeLessThanOrEqual(MAX_TOOL_TEXT_CHARS);
});

it("keeps a completed click successful when subsequent snapshot and screenshot evidence fails", async () => {
  await pages
    .entry("web")
    .page.setContent(`<button onclick="fetch('/write',{method:'POST'})">Submit</button>`);
  const button = await ref("Submit");
  const before = await pages.observe("web", { actor: "alice" });
  vi.spyOn(pages, "observe")
    .mockResolvedValueOnce(before)
    .mockRejectedValue(new Error("private-evidence-error"));
  vi.spyOn(pages, "snapshot").mockRejectedValue(new Error("private-snapshot-error"));
  expect(await call("web_click", { ref: button })).toMatchObject({
    ok: true,
    data: { snapshotError: "snapshot_unavailable", observationError: "observation_unavailable" },
  });
  await expect.poll(() => writes).toBe(1);
  expect(fallback.execute).not.toHaveBeenCalled();
});

it("corrects a moved scroll toward the target without applying the delta twice", async () => {
  const page = pages.entry("web").page;
  await page.setContent(
    '<div style="height:2000px"></div><button>Target</button><div style="height:4000px"></div>'
  );
  const result = await call("web_scroll", { deltaY: 2500, targetRef: await ref("Target") });
  expect(result).toMatchObject({ ok: true, data: { attempts: 2 } });
  const box = await page.getByRole("button", { name: "Target" }).boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(980);
  expect(fallback.execute).not.toHaveBeenCalled();
});

it("reports a moved scroll with an unverifiable target without fallback", async () => {
  const page = pages.entry("web").page;
  await page.setContent(
    '<div style="height:0;overflow:hidden"><button>Target</button></div><div style="height:4000px"></div>'
  );
  const targetRef = await ref("Target");
  const result = await call("web_scroll", { deltaY: 500, targetRef });
  expect(result).toMatchObject({ ok: true, data: { verification: "target_not_visible" } });
  expect(fallback.execute).not.toHaveBeenCalled();
});

it("classifies policy rejection, stale refs and timeouts without exposing browser messages", async () => {
  expect(await call("web_goto", { url: `blob:${origin}/fake-secret` })).toMatchObject({
    ok: false,
    error: { code: "url_forbidden" },
  });
  expect(await call("web_click", { ref: "e99999" })).toMatchObject({
    ok: false,
    error: { code: "stale_ref" },
  });
  pages.entry("web").context.setDefaultTimeout(1000);
  expect(await call("web_wait_for", { text: "private-missing-text" })).toMatchObject({
    ok: false,
    error: { code: "timeout" },
  });
  expect(fallback.execute).not.toHaveBeenCalled();
});

it.each(["canceled", "navigation_aborted"] as const)(
  "preserves %s when the after observation also fails",
  async (code) => {
    const entry = pages.entry("web");
    const started = entry.page.waitForRequest(`${origin}/hang`);
    const result = call("web_goto", { url: `${origin}/hang` });
    await started;
    if (code === "canceled") actionController.abort();
    else await entry.browser.close();
    const settled = await result;
    expect(settled.ok).toBe(false);
    if (settled.ok) throw new Error("Expected interrupted navigation");
    // Navigation can abort before the disconnected notification is delivered.
    expect(code === "canceled" ? ["canceled"] : ["navigation_aborted", "browser_closed"]).toContain(
      settled.error.code
    );
    expect(pages.list()).toEqual([]);
  }
);

it("classifies a browser closed during a locator wait without raw error content", async () => {
  const { page, browser } = pages.entry("web");
  let waiting!: () => void;
  const started = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const getByText = page.getByText.bind(page);
  vi.spyOn(page, "getByText").mockImplementation((...args) => {
    const locator = getByText(...args);
    waiting();
    return locator;
  });
  const result = call("web_wait_for", { text: "private-missing-text" });
  await started;
  await browser.close();
  expect(await result).toMatchObject({
    ok: false,
    error: { code: "browser_closed", message: "Browser view closed" },
  });
});

it.each([
  "[",
  ".x::before",
  ":is(.acct::before)",
  ".a\\",
  "a:first-letter",
  '[data-testid="balance',
  "[data-testid=balance] /* balance",
  ":not(:not([data-testid=balance])",
])("rejects invalid target selector %s before navigation", async (selector) => {
  pages.config.sensitiveSelectors = [selector, ".acct"];
  await expect(
    pages.open(
      { actor: "alice", view: "invalid", type: "page", url: origin },
      { emit: new FakeStage().append, signal: actionController.signal }
    )
  ).rejects.toThrow("Invalid sensitiveSelectors entry at index 0");
});
