import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const app = path.resolve(import.meta.dirname, "..");
const out = path.join(app, "docs/evidence/1206");
await mkdir(out, { recursive: true });
const fixture = await mkdtemp(
  path.join(process.env.QA_STUDIO_EVIDENCE_TMP ?? path.join(app, ".next"), "runs-fixture-")
);
const root = path.join(fixture, "demo");
await mkdir(root);
await writeFile(path.join(root, "config.yaml"), "projectId: demo\n");
const report = {
  node: process.version,
  browser: "",
  platform: process.platform,
  revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  clock: "2026-10-26T01:40:00Z",
  checks: [],
  captures: [],
};
function check(name, value) {
  assert.ok(value, name);
  report.checks.push(name);
}
async function record(id, index = 0) {
  const dir = path.join(root, "runs", id);
  await mkdir(dir, { recursive: true });
  const startedAt = Date.parse(report.clock) - index * 60000;
  const flow =
    index === 2
      ? "檢查超長的中文流程名稱與沒有空格的英文 VeryLongFlowNameWithoutAnySpacesToVerifyResponsiveWrapping"
      : index % 2
        ? "Open settings"
        : "Sign in";
  const verdict = ["failed", "passed", "inconclusive", "error", "canceled", "unknown"][
    Math.abs(index) % 6
  ];
  const snapshot = {
    schemaVersion: 1,
    capturedAt: startedAt,
    projectId: "demo",
    timeZone: { value: "UTC", source: "config" },
    definitions: {
      flow: { source: "fixture.yaml", sha256: "a".repeat(64) },
      suite: null,
      config: null,
    },
    target: {
      name: "local",
      origin: "http://localhost",
      allow: ["localhost"],
      access: "none",
      prodSafeOnly: false,
    },
    effective: {
      prod: "never",
      tier: null,
      budget: null,
      record: [],
      retries: 0,
      headed: false,
      level: null,
    },
    declared: {
      runtime: "claude-code",
      modelAccess: "login",
      placement: "local-host",
      capabilities: {
        surfaces: ["web"],
        recording: ["rrweb"],
        levels: ["semantic", "pixel", "hybrid"],
      },
    },
    observed: {
      runtime: null,
      modelAccess: null,
      credentialSource: null,
      placement: null,
      capabilities: null,
    },
    versions: { cli: "0.0.0", engine: "0.0.0", node: "22.23.4", commit: null, dirty: null },
    environment: { subscriptionToken: "unknown", cloudflareAccess: "unknown" },
  };
  await writeFile(
    path.join(dir, "run.json"),
    JSON.stringify({
      run: {
        id,
        flow,
        startedAt,
        ...(index % 3 === 0 && { metadata: { executionSnapshot: snapshot } }),
      },
      eventIndex: { bytes: 0, count: 0, lastSeq: 0, lastT: 0 },
      ...(index !== 6 && { result: { verdict, finishedAt: startedAt + 42000 } }),
    })
  );
}
const child = spawn(
  process.execPath,
  [path.join(app, "scripts/launch.mjs"), "--root", root, "--no-open"],
  { cwd: app, stdio: ["ignore", "pipe", "pipe"] }
);
let stderr = "";
child.stderr.on("data", (data) => {
  stderr += data;
});
const browser = await chromium.launch({ headless: true });
try {
  const url = await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(Error(`Launcher timeout: ${stderr}`)), 35000);
    child.stdout.on("data", (data) => {
      output += data;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/session#[a-f0-9]+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(Error(stderr || "Launcher exited"));
    });
  });
  report.browser = browser.version();
  const origin = new URL(url).origin;
  const api = `${origin}/api/projects/demo/runs`;
  const runs = `${origin}/projects/demo/runs`;
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  await context.route("**/api/projects/*/runs?**", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, capturedAt: report.clock } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => console.error("Browser error:", error.message));
  await page.clock.setFixedTime(new Date(report.clock));
  async function capture(file) {
    await page.screenshot({ path: path.join(out, file), fullPage: true, animations: "disabled" });
    report.captures.push(file);
  }
  async function visit(query = "") {
    await page.goto(runs + query);
    await page.getByRole("heading", { name: "Runs", exact: true }).waitFor();
  }
  async function loaded() {
    await page.locator("table tbody tr").first().waitFor({ state: "attached" });
  }
  check("anonymous API rejected", (await context.request.get(api)).status() === 401);
  check(
    "forged scope headers rejected",
    (
      await context.request.get(api, {
        headers: { "x-studio-principal": "local-owner", "x-studio-project": "demo" },
      })
    ).status() === 401
  );
  await page.goto(url);
  await page.getByText("No runs yet.", { exact: true }).waitFor();
  await page.getByRole("link", { name: "Browse flows" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForURL("**/projects/demo/flows");
  check("empty Browse flows keyboard keeps project", true);
  await page.setViewportSize({ width: 390, height: 900 });
  await visit();
  await page.getByRole("link", { name: "Browse flows" }).click();
  await page.waitForURL("**/projects/demo/flows");
  check("empty Browse flows phone keeps project", true);
  await visit();
  await capture("empty-390.png");
  for (let i = 0; i < 27; i++) await record(`run-${String(i).padStart(2, "0")}`, i);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("button", { name: /Show 20 updates/ }).click();
  await loaded();
  check(
    "page size twenty without guessed totals",
    (await page.locator("table tbody tr").count()) === 20
  );
  check(
    "missing duration stays Not recorded",
    await page
      .locator('[data-run-id="run-06"]')
      .getByRole("cell", { name: "Not recorded", exact: true })
      .isVisible()
  );
  check(
    "missing usage stays Not recorded",
    await page.locator("main").getByText("Not recorded", { exact: true }).first().isVisible()
  );
  check(
    "canonical run link",
    (await page.locator("#run-run-00").getAttribute("href")) === "/projects/demo/runs/run-00"
  );
  check(
    "cross project API rejected",
    (await context.request.get(`${origin}/api/projects/other/runs`)).status() === 404
  );
  check(
    "API invalid query rejected",
    (await context.request.get(`${api}?result=nope`)).status() === 400
  );
  check("API no store", (await context.request.get(api)).headers()["cache-control"] === "no-store");
  const target = await (
    await context.request.get(`${api}?target=local&date=1d&flow=Sign+in&result=failed`)
  ).json();
  check(
    "target date flow result filters use recorded metadata",
    target.data.rows.length === 4 &&
      target.data.rows.every(
        (row) => row.target === "local" && row.status.status === "failed" && row.flow === "Sign in"
      )
  );
  const firstDatePage = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/projects/demo/runs" &&
      url.searchParams.get("date") === "1d" &&
      !url.searchParams.has("cursor")
    );
  });
  await visit("?date=1d");
  const dateData = (await (await firstDatePage).json()).data;
  await loaded();
  const dateNextPage = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/projects/demo/runs" &&
      url.searchParams.get("date") === "1d" &&
      url.searchParams.has("cursor")
    );
  });
  await page.getByRole("button", { name: "Load more", exact: true }).click();
  const dateNext = await dateNextPage;
  check(
    "date pagination carries the first page since",
    Number(new URL(dateNext.url()).searchParams.get("since")) === dateData.since &&
      (await dateNext.json()).data.since === dateData.since
  );
  await page.getByText("All matching runs loaded.", { exact: true }).waitFor();
  const refreshDateFirst = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/projects/demo/runs" &&
      url.searchParams.get("date") === "1d" &&
      !url.searchParams.has("cursor")
    );
  });
  const refreshDateNext = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/projects/demo/runs" &&
      url.searchParams.get("date") === "1d" &&
      url.searchParams.has("cursor")
    );
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const refreshedSince = (await (await refreshDateFirst).json()).data.since;
  const refreshedNext = await refreshDateNext;
  check(
    "refresh pins every loaded page to its new first page since",
    Number(new URL(refreshedNext.url()).searchParams.get("since")) === refreshedSince &&
      !new URL((await refreshDateFirst).url()).searchParams.has("since")
  );
  await visit("?q=no-match");
  await page.getByText("No runs match your filters.", { exact: true }).waitFor();
  check(
    "filtered empty offers clear instead of Browse flows",
    (await page.getByRole("link", { name: "Browse flows" }).count()) === 0
  );
  await capture("filtered-empty-1440.png");
  await page.getByRole("button", { name: "Clear filters", exact: true }).first().click();
  await loaded();
  await page.getByRole("searchbox", { name: "Search runs" }).fill("Sign");
  await page.waitForURL("**?q=Sign");
  await page.waitForFunction(() => document.querySelectorAll("table tbody tr").length === 13);
  await page.reload();
  await loaded();
  check("URL search survives reload", (await page.getByRole("searchbox").inputValue()) === "Sign");
  await visit();
  await loaded();
  await page.route("**/api/projects/demo/runs?**", (route) =>
    new URL(route.request().url()).searchParams.has("cursor")
      ? route.fulfill({ status: 503, json: { error: "fixture" } })
      : route.fallback()
  );
  await page.getByRole("button", { name: "Load more", exact: true }).click();
  await page.getByRole("button", { name: "Retry load more" }).waitFor();
  check(
    "next page error retains twenty rows",
    (await page.locator("table tbody tr").count()) === 20
  );
  await capture("next-page-error-1440.png");
  await page.unroute("**/api/projects/demo/runs?**");
  await page.getByRole("button", { name: "Retry load more" }).click();
  await page.getByText("All matching runs loaded.", { exact: true }).waitFor();
  check(
    "next page retry appends all twenty seven",
    (await page.locator("table tbody tr").count()) === 27
  );
  await page.locator("#run-run-20").focus();
  const before = await page.evaluate(() => ({
    y: scrollY,
    focus: document.activeElement.id,
    ids: [...document.querySelectorAll("table tbody tr")].map((row) => row.dataset.runId),
  }));
  await record("new-run", -1);
  await page
    .getByRole("button", { name: "Show 1 update", exact: true })
    .waitFor({ timeout: 15000 })
    .catch(async (error) => {
      console.error(
        await page.evaluate(() => ({
          text: document.body.innerText,
          visibility: document.visibilityState,
        }))
      );
      throw error;
    });
  const pending = await page.evaluate(() => ({
    y: scrollY,
    focus: document.activeElement.id,
    ids: [...document.querySelectorAll("table tbody tr")].map((row) => row.dataset.runId),
  }));
  check(
    "pending update preserves row order",
    JSON.stringify(before.ids) === JSON.stringify(pending.ids)
  );
  check("pending update preserves focused row", before.focus === pending.focus);
  check("pending update preserves scroll anchor", Math.abs(before.y - pending.y) < 2);
  await capture("updates-pending-1440.png");
  await page.getByRole("button", { name: "Show 1 update", exact: true }).click();
  check(
    "explicit update puts new run first",
    (await page.locator("table tbody tr").first().getAttribute("data-run-id")) === "new-run"
  );
  check(
    "applying updates leaves useful keyboard focus",
    await page.locator("#runs-refresh").evaluate((node) => node === document.activeElement)
  );
  await page.locator("#run-run-20").focus();
  const backY = await page.evaluate(() => scrollY);
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Page not available.", exact: true }).waitFor();
  const restoredRefresh = page.waitForResponse(
    (response) =>
      response.url().includes("/api/projects/demo/runs?") &&
      new URL(response.url()).searchParams.has("cursor")
  );
  await page.goBack();
  await loaded();
  await page.waitForFunction((y) => Math.abs(scrollY - y) < 2, backY);
  check(
    "Back restores loaded pages and scroll",
    (await page.locator("table tbody tr").count()) === 28
  );
  check(
    "Back restores focused run",
    await page.locator("#run-run-20").evaluate((node) => node === document.activeElement)
  );
  await restoredRefresh;
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  await page.route("**/api/projects/demo/runs?**", (route) => route.abort("failed"));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Couldn't refresh runs. Studio is unavailable.", { exact: true }).waitFor();
  check(
    "stale keeps rows and timestamp",
    (await page.locator("table tbody tr").count()) === 28 &&
      (await page.getByText(/Showing data from/).isVisible())
  );
  await page.evaluate(() => scrollTo(0, 0));
  await capture("stale-1440.png");
  await page.unroute("**/api/projects/demo/runs?**");
  for (const width of [390, 767, 768, 1024, 1279, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    check(
      `no overflow ${width}`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    check(`table breakpoint ${width}`, (await page.locator("table").isVisible()) === width >= 768);
  }
  await page.setViewportSize({ width: 390, height: 900 });
  check(
    "phone input sixteen pixels",
    await page
      .getByRole("searchbox")
      .evaluate((node) => parseFloat(getComputedStyle(node).fontSize) >= 16)
  );
  await page.getByRole("button", { name: "Filter", exact: true }).click();
  await page.getByRole("dialog").waitFor();
  await page.getByRole("radio", { name: "Failed", exact: true }).click();
  await page.waitForURL("**result=failed");
  check("phone filter applies without closing sheet", await page.getByRole("dialog").isVisible());
  for (let i = 0; i < 30; i++) await page.keyboard.press("Tab");
  check(
    "filter sheet traps keyboard focus",
    await page.getByRole("dialog").evaluate((node) => node.contains(document.activeElement))
  );
  await capture("filter-sheet-390.png");
  await page.keyboard.press("Escape");
  check(
    "filter sheet restores focus",
    await page
      .getByRole("button", { name: "Filter", exact: true })
      .evaluate((node) => node === document.activeElement)
  );
  const filterBox = await page.getByRole("button", { name: "Filter", exact: true }).boundingBox();
  check("phone filter target forty four pixels", filterBox.width >= 44 && filterBox.height >= 44);
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  check(
    "200 percent zoom without overflow",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  );
  await page.evaluate(() => {
    document.documentElement.style.zoom = "";
  });
  for (const width of [390, 1024, 1280, 1440])
    for (const theme of ["light", "dark"]) {
      await context.addCookies([{ name: "cv-theme", value: theme, url: origin }]);
      await page.setViewportSize({ width, height: 900 });
      await visit();
      await loaded();
      await page.evaluate(() => scrollTo(0, 0));
      await page.evaluate(() => document.fonts.ready);
      check(
        `${width} ${theme} no overflow`,
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
      );
      const axe = await new AxeBuilder({ page }).analyze();
      assert.deepEqual(
        axe.violations
          .filter((v) => ["serious", "critical"].includes(v.impact))
          .map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })),
        [],
        `${width} ${theme} axe`
      );
      report.checks.push(`${width} ${theme} axe`);
      await capture(`runs-${width}-${theme}.png`);
    }
  // New URL avoids the in-memory view cache for initial-state injection.
  await page.route("**/api/projects/demo/runs?**", (route) =>
    route.fulfill({ status: 503, json: { error: "fixture" } })
  );
  await visit("?q=initial-error");
  await page.getByText("Couldn't load runs. Studio is unavailable.", { exact: true }).waitFor();
  await capture("initial-error-1440.png");
  await page.unroute("**/api/projects/demo/runs?**");
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/projects/demo/runs?**", async (route) => {
    await gate;
    await route.fallback();
  });
  await visit("?q=loading-fixture");
  await page.getByText("Loading runs…", { exact: true }).waitFor();
  await capture("loading-1440.png");
  release();
  await page.getByText("No runs match your filters.", { exact: true }).waitFor();
  await page.unroute("**/api/projects/demo/runs?**");
  await writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`Passed ${report.checks.length} checks; ${report.captures.length} screenshots`);
  await context.close();
} finally {
  await browser.close();
  if (child.exitCode === null && !child.signalCode) {
    child.kill("SIGTERM");
    await once(child, "exit");
  }
  await rm(fixture, { recursive: true, force: true });
}
