import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { runFixture } from "./run-fixture.mjs";
const app = path.resolve(import.meta.dirname, ".."),
  out = path.join(app, "docs/evidence/1207");
await mkdir(out, { recursive: true });
const root = await mkdtemp(path.join(app, ".next/run-fixture-"));
await writeFile(path.join(root, "config.yaml"), "projectId: replay\ntimeZone: Asia/Taipei\n");
const fixture = await runFixture(root);
await runFixture(root, "missing", "");
await rm(path.join(root, "runs/missing/stage"), { recursive: true });
await runFixture(root, "broken");
await writeFile(path.join(root, "runs/broken/stage/views/web/000001.ndjson.gz"), "corrupt");
const noFailure = await runFixture(root, "no-failure");
const noFailureRows = [
  {
    seq: 1,
    t: 0,
    kind: "run_finished",
    by: "conductor",
    verdict: "failed",
    reason: "No failure step recorded",
  },
];
const noFailureLog = noFailureRows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const noFailureMetadata = JSON.parse(
  await readFile(path.join(noFailure.directory, "run.json"), "utf8")
);
noFailureMetadata.eventIndex = {
  bytes: Buffer.byteLength(noFailureLog),
  count: 1,
  lastSeq: 1,
  lastT: 0,
};
await writeFile(path.join(noFailure.directory, "run.json"), JSON.stringify(noFailureMetadata));
await writeFile(path.join(noFailure.directory, "events.ndjson"), noFailureLog);
const report = { checks: [], captures: [], node: process.version, browser: "" },
  check = (name, value) => {
    assert.ok(value, name);
    report.checks.push(name);
  };
const child = spawn(
  process.execPath,
  [path.join(app, "scripts/launch.mjs"), "--root", root, "--no-open"],
  { cwd: app, stdio: ["ignore", "pipe", "pipe"] }
);
let browser;
try {
  const bootstrap = await new Promise((resolve, reject) => {
    let output = "",
      errors = "";
    const timer = setTimeout(() => reject(Error("Launcher timeout")), 35000);
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/session#[a-f0-9]+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(Error(errors || "Launcher exited"));
    });
  });
  const origin = new URL(bootstrap).origin;
  browser = await chromium.launch({ headless: true });
  report.browser = browser.version();
  const context = await browser.newContext({
    viewport: { width: 390, height: 900 },
    locale: "en-US",
    timezoneId: "Asia/Taipei",
    reducedMotion: "reduce",
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.copied = text;
          if (window.denyClipboard) throw Error("denied");
        },
      },
    });
  });
  const page = await context.newPage(),
    errors = [],
    external = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (!r.url().startsWith(origin) && /^https?:/.test(r.url())) external.push(r.url());
  });
  await page.goto(bootstrap);
  await page.waitForURL("**/projects/replay/runs");
  const visit = async (id = "checkout", query = "") => {
    await page.goto(`${origin}/projects/replay/runs/${id}${query}`);
    await page.getByRole("heading", { level: 1 }).waitFor({ state: "attached" });
    await page.evaluate(() => document.fonts.ready);
  };
  const ready = async () => {
    try {
      await page
        .getByRole("status", { includeHidden: true })
        .filter({ hasText: "Recording ready" })
        .waitFor({ timeout: 20000 });
    } catch (error) {
      console.error(await page.locator("body").innerText());
      await page.screenshot({ path: path.join(out, "debug.png"), fullPage: true });
      throw error;
    }
  };
  const close = async () => {
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  };
  async function capture(name) {
    await page.evaluate(async () => {
      document.activeElement?.blur();
      window.scrollTo(0, 0);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    check(
      `${name} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    const result = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      result.violations
        .filter((x) => ["serious", "critical"].includes(x.impact))
        .map((x) => ({ id: x.id, targets: x.nodes.map((n) => n.target) })),
      [],
      `${name} axe`
    );
    report.checks.push(`${name} axe`);
    await page.screenshot({
      path: path.join(out, `${name}.png`),
      fullPage: true,
      animations: "disabled",
    });
    report.captures.push(`${name}.png`);
  }
  await page.goto(`${origin}/projects/replay/runs?q=Checkout&result=failed`);
  const runLink = page.locator('a[href="/projects/replay/runs/checkout"]:visible');
  await runLink.waitFor();
  await runLink.focus();
  await runLink.click();
  await page.getByRole("button", { name: "Back to Runs" }).click();
  await page.waitForURL("**/runs?q=Checkout&result=failed");
  await runLink.waitFor();
  check(
    "phone Back retains Runs filters",
    new URL(page.url()).searchParams.get("q") === "Checkout"
  );
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("href") === "/projects/replay/runs/checkout"
  );
  check(
    "phone Back restores run focus",
    await runLink.evaluate((e) => e === document.activeElement)
  );
  await visit();
  await ready();
  check(
    "default paused at recorded failure",
    (await page.getByLabel("Playback position", { exact: true }).inputValue()) === "31125"
  );
  check(
    "failure navigation before recording",
    await page.evaluate(
      () =>
        document.querySelector('[aria-label="Run result"]').getBoundingClientRect().bottom <
        document.querySelector('[aria-label="Recording"]').getBoundingClientRect().top
    )
  );
  check(
    "failure view comes from recorded event",
    await page.getByText("Failure view: web", { exact: true }).isVisible()
  );
  check(
    "phone Refresh shares back header row",
    await page.getByRole("button", { name: "Refresh", exact: true }).evaluate((e) => {
      const header = document.querySelector('header:has(button[aria-label="Back to Runs"])');
      const a = e.getBoundingClientRect(),
        b = header.getBoundingClientRect();
      return a.top >= b.top && a.bottom <= b.bottom;
    })
  );
  const frame = page.frameLocator('iframe[title="web recording"]').locator("[data-rrweb-surface]");
  await frame.getByText("Checkout unavailable", { exact: true }).waitFor();
  check(
    "recorded CSS embedded",
    (await frame.locator("body").evaluate((e) => getComputedStyle(e).paddingTop)) === "40px"
  );
  check(
    "sandbox excludes same origin",
    (await page.locator('iframe[title="web recording"]').getAttribute("sandbox")) ===
      "allow-scripts"
  );
  const outer = page.frames().find((f) => f.parentFrame() === page.mainFrame());
  check(
    "frame cannot read session or parent",
    await outer.evaluate(() => {
      let cookie = false,
        parentDom = false;
      try {
        void document.cookie;
        cookie = true;
      } catch {}
      try {
        void parent.document.body;
        parentDom = true;
      } catch {}
      return !cookie && !parentDom;
    })
  );
  check("recorded scripts blocked", await frame.locator("html").evaluate(() => !window.pwned));
  check(
    "replay content is inert and ignores pointer events",
    await outer.evaluate(() => {
      const replay = document.getElementById("replay");
      return replay.inert && getComputedStyle(replay).pointerEvents === "none";
    })
  );
  async function tabSkipsRecording(label) {
    await page.getByRole("button", { name: label, exact: true }).focus();
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      check(
        `Tab ${i + 1} skips recording from ${label}`,
        await page.evaluate(() => document.activeElement?.tagName !== "IFRAME")
      );
    }
    check(
      `recorded input cannot take focus from ${label}`,
      await frame.getByLabel("Test value").evaluate((e) => {
        e.focus();
        return e.getRootNode().activeElement !== e;
      })
    );
  }
  await tabSkipsRecording("Inspect");
  const before = page.url();
  await frame.locator('button[type="submit"]').evaluate((e) => e.form.requestSubmit());
  await frame.locator("a").evaluate((e) => e.click());
  check("form and top navigation blocked", page.url() === before);
  await page.evaluate(() => window.postMessage({ kind: "error", nonce: "wrong" }, "*"));
  check(
    "forged parent message ignored",
    await page.getByRole("status").filter({ hasText: "Recording ready" }).isVisible()
  );
  check("no external recording requests", external.length === 0);
  for (const width of [390, 1024, 1280, 1440])
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme
      );
      await capture(`run-${width}-${theme}`);
    }
  for (const width of [767, 768, 1279, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    check(
      `breakpoint ${width} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    check(
      `breakpoint ${width} share visibility`,
      (await page.getByRole("button", { name: "Share", exact: true }).count()) === 1
    );
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => (document.body.style.zoom = "2"));
  check(
    "200 percent zoom no overflow",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  );
  await page.evaluate(() => (document.body.style.zoom = ""));
  await page.setViewportSize({ width: 390, height: 900 });
  const steps = page.locator('section[aria-labelledby="steps-title"]');
  check(
    "step targets at least 44px",
    await steps
      .locator("button")
      .evaluateAll((nodes) => nodes.every((e) => e.getBoundingClientRect().height >= 44))
  );
  check("no nested interactions", (await steps.locator("button button, button a").count()) === 0);
  await steps.getByRole("button", { name: "checkout visitor", exact: false }).focus();
  await page.keyboard.press("Enter");
  check("step Enter seeks start", new URL(page.url()).searchParams.get("t") === "1000");
  await steps.getByRole("button", { name: "Step actions" }).first().click();
  await page.getByRole("button", { name: "Failure 00:31.125" }).click();
  check("failure recorded time", new URL(page.url()).searchParams.get("t") === "31125");
  await close();
  check(
    "sheet restores focus",
    await steps
      .getByRole("button", { name: "Step actions" })
      .first()
      .evaluate((e) => e === document.activeElement)
  );
  await steps.getByRole("button", { name: "Step actions" }).last().click();
  check(
    "missing End disabled",
    await page.getByRole("button", { name: "End Not recorded" }).isDisabled()
  );
  check(
    "missing Failure disabled",
    await page.getByRole("button", { name: "Failure Not recorded" }).isDisabled()
  );
  await close();
  const slider = page.getByLabel("Playback position", { exact: true });
  await slider.focus();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowRight");
  check("slider keyboard 5s", (await slider.inputValue()) === "5000");
  await slider.scrollIntoViewIfNeeded();
  const sliderBox = await slider.boundingBox(),
    beforeDrag = page.url();
  await page.mouse.move(sliderBox.x + sliderBox.width * 0.3, sliderBox.y + sliderBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(sliderBox.x + sliderBox.width * 0.6, sliderBox.y + sliderBox.height / 2);
  check("drag preview leaves URL unchanged", page.url() === beforeDrag);
  await page.mouse.up();
  await page.waitForURL((url) => url.href !== beforeDrag);
  check("drag release replaces URL", page.url() !== beforeDrag);
  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.keyboard.press("Shift+Tab");
  check(
    "sheet traps backward focus",
    await page.getByRole("dialog").evaluate((e) => e.contains(document.activeElement))
  );
  await page.keyboard.press("Tab");
  check(
    "sheet traps forward focus",
    await page.getByRole("dialog").evaluate((e) => e.contains(document.activeElement))
  );
  await page.getByLabel("Go to time", { exact: true }).fill("00:60");
  await page.getByRole("button", { name: "Go", exact: true }).click();
  check(
    "invalid time explained",
    await page.getByText("Enter a time within this recording.").isVisible()
  );
  await page.getByLabel("Go to time", { exact: true }).fill("00:10.125");
  await page.getByRole("button", { name: "Go", exact: true }).click();
  check("precise time input", new URL(page.url()).searchParams.get("t") === "10125");
  await capture("more-390-dark");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const playingUrl = page.url();
  await page.waitForTimeout(650);
  check("playback leaves URL unchanged", page.url() === playingUrl);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("checkbox", { name: /Start at current time/ }).check();
  await page.waitForTimeout(650);
  const clickTime = Number(await slider.inputValue());
  await page.getByRole("dialog").getByRole("button", { name: "Copy link" }).click();
  const copied = await page.evaluate(() => window.copied);
  check(
    "copy uses click time",
    Number(new URL(copied).searchParams.get("t")) >= clickTime &&
      Number(new URL(copied).searchParams.get("t")) > 10125
  );
  check(
    "copy includes scope and view",
    new URL(copied).pathname === "/projects/replay/runs/checkout" &&
      new URL(copied).searchParams.get("view") === "web"
  );
  await page.evaluate(() => (window.denyClipboard = true));
  await page.getByRole("dialog").getByRole("button", { name: "Copy link" }).click();
  check(
    "clipboard fallback selectable",
    await page.getByRole("dialog").getByLabel("Share link").isVisible()
  );
  const downloadEvent = page.waitForEvent("download");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Download report", exact: true })
    .click();
  check(
    "report attachment downloads",
    (await downloadEvent).suggestedFilename() === "run-checkout.html"
  );
  const reportResponse = await context.request.get(
    `${origin}/api/projects/replay/runs/checkout/report`
  );
  check(
    "report has sandbox CSP",
    reportResponse.headers()["content-security-policy"].includes("sandbox")
  );
  await rm(path.join(fixture.directory, "report.html"));
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Download report", exact: true })
    .click();
  await page.getByRole("link", { name: "Open in browser" }).waitFor();
  check("download failure fallback", true);
  await close();
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  check("pause replaces URL", Number(new URL(page.url()).searchParams.get("t")) > 10125);
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  check(
    "one player while inspecting",
    (await page.locator('iframe[title="web recording"]').count()) === 1
  );
  await ready();
  await tabSkipsRecording("Reset to fit");
  check(
    "Inspect keeps page within viewport",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  );
  await page.getByRole("button", { name: "Reset to fit", exact: true }).click();
  await ready();
  await page.getByRole("tab", { name: "Events", exact: true }).focus();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("tab", { name: "Runtime", exact: true, selected: true }).waitFor();
  check(
    "Details tabs support keyboard",
    (await page
      .getByRole("tab", { name: "Runtime", exact: true })
      .getAttribute("aria-selected")) === "true"
  );
  await page.getByText("checkout", { exact: true }).last().waitFor();
  await visit("checkout", "?view=missing&t=5000");
  await page.getByText("This view is not available.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "View: missing", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "web", exact: true }).click();
  check(
    "view selection retains time",
    new URL(page.url()).searchParams.get("view") === "web" &&
      new URL(page.url()).searchParams.get("t") === "5000"
  );
  await close();
  await ready();
  await visit("no-failure");
  await page.getByText("Failure time not recorded. Starting at 00:00.", { exact: true }).waitFor();
  check(
    "missing failure time explicitly falls back to zero",
    (await page.getByRole("button", { name: "Go to failure" }).isDisabled()) &&
      (await slider.inputValue()) === "0"
  );
  await visit("missing");
  await page.getByText("No recording available.", { exact: true }).waitFor();
  check(
    "missing failure view stays Not recorded",
    await page.getByText("Failure view: Not recorded", { exact: true }).isVisible()
  );
  check(
    "missing recording retains result and steps",
    (await page.getByRole("button", { name: "Go to failure" }).isVisible()) &&
      (await steps.isVisible())
  );
  await capture("missing-390-dark");
  await visit("broken");
  await page.getByText("Recording unavailable", { exact: true }).first().waitFor();
  check(
    "corrupt block isolated",
    await page.getByRole("button", { name: "Go to failure" }).isVisible()
  );
  await capture("broken-390-dark");
  for (const endpoint of [
    "/api/projects/other/runs/checkout/report",
    "/api/projects/replay/runs/checkout/block?view=other&id=0",
    "/api/projects/replay/runs/checkout/block?view=web&id=../private",
  ])
    check(`reject ${endpoint}`, (await context.request.get(origin + endpoint)).status() === 404);
  const largeIndex = async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.index.blocks[0].rawBytes = 33 * 1024 * 1024;
    await route.fulfill({ response, json: body });
  };
  await page.route("**/runs/checkout/index?*", largeIndex);
  await visit("checkout");
  await page.getByText("Recording too large.", { exact: true }).first().waitFor();
  check(
    "oversized recording retains result and stops",
    (await page.getByRole("button", { name: "Go to failure" }).isVisible()) &&
      !(await page.getByRole("button", { name: "Pause", exact: true }).count())
  );
  await page.unroute("**/runs/checkout/index?*", largeIndex);
  await visit("checkout");
  await ready();
  await writeFile(path.join(fixture.directory, "run.json"), "corrupt");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText(/Showing the last available data/).waitFor();
  check(
    "failed refresh retains result",
    await page.getByRole("button", { name: "Go to failure" }).isVisible()
  );
  await capture("stale-390-dark");
  check(
    "safe browser projection",
    !/SNAPSHOT_SENTINEL|UNCOMMITTED_SENTINEL/.test(await page.content())
  );
  check("no page errors", errors.length === 0);
  await context.clearCookies();
  check(
    "report session gate",
    (await context.request.get(`${origin}/api/projects/replay/runs/missing/report`)).status() ===
      401
  );
  await writeFile(path.join(out, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`Verified ${report.checks.length} checks; ${report.captures.length} captures.`);
} catch (error) {
  console.error(error);
  throw error;
} finally {
  await browser?.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}
