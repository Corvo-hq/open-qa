import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const app = path.resolve(import.meta.dirname, "..");
const out = process.env.STUDIO_EVIDENCE_DIR ?? path.join(app, "docs/evidence/1204");
await mkdir(out, { recursive: true });
const root = await mkdtemp(path.join(app, ".next/diagnostics-fixture-"));
const summaryFile = path.join(root, "doctor-summary.json");
const longTarget = `local-${"configuration".repeat(8)}`;
const config = `projectId: diagnostics\ntimeZone: Asia/Taipei\ndefaults: {record: [rrweb]}\ntargets:\n  local: {url: 'http://localhost:3000', allow: [localhost]}\n  ${longTarget}: {url: 'http://localhost:3001', allow: [localhost]}\n`;
const summary = {
  schemaVersion: 1,
  source: "local-cli",
  projectId: "diagnostics",
  target: "local",
  capturedAt: "2020-01-25T01:40:00.000Z",
  timeZone: "Asia/Taipei",
  presence: [
    { key: "QA_RESOURCE_POOLS", state: "set", value: "SECRET_SENTINEL" },
    { key: "QA_CF_ACCESS_CLIENT_SECRET", state: "missing" },
    { key: "QA_GMAIL_REFRESH_TOKEN", state: "unknown" },
  ],
  checks: [
    { id: "runtime", status: "passed", checkedAt: "2020-01-25T01:39:00.000Z" },
    {
      id: "login",
      status: "failed",
      checkedAt: "2020-01-25T01:39:10.000Z",
      rawError: "SECRET_SENTINEL",
    },
    { id: "browser", status: "passed", checkedAt: "2020-01-25T01:39:20.000Z" },
  ],
  supported: {
    runtimes: ["claude-code", "codex"],
    modelAccess: "login",
    stage: "local-host",
    views: ["web", "telegram", "discord", "email"],
    recording: ["rrweb"],
    desktop: false,
  },
};
await writeFile(path.join(root, "config.yaml"), config);
await writeFile(summaryFile, JSON.stringify(summary));
const report = { checks: [], captures: [], node: process.version, browser: "" };
function check(name, value) {
  assert.ok(value, name);
  report.checks.push(name);
}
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
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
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
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    timezoneId: "Asia/Taipei",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const errors = [],
    external = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin !== origin) {
      external.push(route.request().url());
      await route.abort();
    } else await route.continue();
  });
  await page.clock.setFixedTime(new Date("2026-10-26T01:40:00Z"));
  await page.goto(bootstrap);
  await page.waitForURL("**/projects/diagnostics/runs");
  async function visit(section) {
    const response = await page.goto(`${origin}/projects/diagnostics/settings/${section}`);
    check(`${section} authorized GET`, response?.ok());
    await page.getByRole("heading", { level: 1 }).waitFor({ state: "attached" });
    await page.evaluate(() => document.fonts.ready);
  }
  async function capture(name) {
    check(
      `${name} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    check(`${name} safe DOM and RSC`, !/SECRET_SENTINEL|rawError/.test(await page.content()));
    const result = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      result.violations
        .filter((item) => ["serious", "critical"].includes(item.impact))
        .map((item) => ({ id: item.id, targets: item.nodes.map((node) => node.target) })),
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
  let holdLoading = true;
  let releaseLoading;
  const loadingGate = new Promise((resolve) => {
    releaseLoading = resolve;
  });
  await page.route("**/projects/diagnostics/settings/environment?*", async (route) => {
    if (
      holdLoading &&
      route.request().headers().rsc === "1" &&
      !route.request().headers()["next-router-prefetch"]
    )
      await loadingGate;
    await route.continue();
  });
  await page.goto(`${origin}/projects/diagnostics/settings`);
  const environmentLink = page.getByRole("link", { name: "Environment", exact: true }).last();
  await environmentLink.hover();
  await page.waitForLoadState("networkidle");
  const navigation = environmentLink.click();
  await page.getByLabel("Loading page", { exact: true }).waitFor();
  for (const width of [390, 1280]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme
      );
      await capture(`loading-${width}-${theme}`);
    }
  }
  holdLoading = false;
  releaseLoading();
  await navigation;
  for (const theme of ["light", "dark"]) {
    await context.addCookies([{ name: "cv-theme", value: theme, url: origin }]);
    for (const width of [390, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const section of ["environment", "runtime"]) {
        await visit(section);
        await page
          .getByText("Saved observations. These checks do not describe current health.")
          .waitFor();
        check(
          `${section} ${width} ${theme} explicit time zone`,
          (await page.locator("main").innerText()).includes("2020, 09:40 (Asia/Taipei)")
        );
        check(
          `${section} ${width} ${theme} old results retained`,
          (await page.getByText("Passed", { exact: true }).count()) === 2
        );
        await capture(`${section}-${width}-${theme}`);
      }
    }
  }
  for (const width of [767, 768, 1279, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await visit("environment");
    check(
      `breakpoint ${width} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    check(
      `breakpoint ${width} phone back`,
      (await page.getByRole("button", { name: "Back to Settings", exact: true }).isVisible()) ===
        width < 768
    );
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await visit("environment");
  await page.getByRole("combobox", { name: "Target" }).selectOption(longTarget);
  await page.getByText("No saved diagnostics for this target.").waitFor();
  check("target scoped query", new URL(page.url()).searchParams.get("target") === longTarget);
  await capture("environment-long-target-390-dark");
  await page.goto(
    `${origin}/projects/diagnostics/settings/environment?target=${encodeURIComponent("local; echo injected")}`
  );
  await page.getByRole("combobox", { name: "Target" }).waitFor();
  check(
    "unrecognized query cannot become a CLI argument",
    !/echo injected/.test(await page.locator("main").innerText())
  );
  check(
    "target picker displays the actual selected scope",
    (await page.getByRole("combobox", { name: "Target" }).inputValue()) === "local"
  );
  async function tabOrder(section, width) {
    await page.setViewportSize({ width, height: 900 });
    await visit(section);
    const expected = [
      page.getByRole("link", { name: "Skip to content", exact: true }),
      ...(width >= 768
        ? [
            page
              .getByRole("button", { name: "Collapse sidebar", exact: true })
              .filter({ visible: true }),
            ...["Runs", "Flows", "Settings", "Design"].map((name) =>
              page
                .getByRole("navigation", { name: "Project navigation", exact: true })
                .filter({ visible: true })
                .getByRole("link", { name, exact: true })
            ),
          ]
        : [page.getByRole("button", { name: "Back to Settings", exact: true })]),
      page.getByRole("button", { name: "Menu", exact: true }),
      ...(width >= 768
        ? [page.locator("main").getByRole("link", { name: "Settings", exact: true })]
        : []),
      page.getByRole("button", { name: "Refresh", exact: true }),
      ...(width >= 768
        ? ["Config", "Environment", "Runtime"].map((name) =>
            page
              .getByRole("navigation", { name: "Settings pages", exact: true })
              .getByRole("link", { name, exact: true })
          )
        : []),
      page.getByRole("combobox", { name: "Target", exact: true }),
    ];
    for (const [index, locator] of expected.entries()) {
      await page.keyboard.press("Tab");
      check(
        `${section} ${width} Tab stop ${index + 1}`,
        await locator.evaluate((node) => node === document.activeElement)
      );
    }
    for (let index = expected.length - 2; index >= 0; index--) {
      await page.keyboard.press("Shift+Tab");
      check(
        `${section} ${width} reverse Tab stop ${index + 1}`,
        await expected[index].evaluate((node) => node === document.activeElement)
      );
    }
    check(
      `${section} ${width} Settings subnav visibility`,
      (await page.getByRole("navigation", { name: "Settings pages", exact: true }).isVisible()) ===
        width >= 768
    );
  }
  for (const width of [390, 1024, 1280]) {
    for (const section of ["environment", "runtime"]) await tabOrder(section, width);
  }
  // S6/S7 return to the S12 list on phones; the list is the subpage switcher.
  await page.setViewportSize({ width: 390, height: 900 });
  await page.evaluate(() => sessionStorage.clear());
  await page.goto(`${origin}/projects/diagnostics/settings`);
  for (const locator of [
    page.getByRole("link", { name: "Skip to content", exact: true }),
    page.getByRole("button", { name: "Menu", exact: true }),
    page.getByRole("link", { name: "Config and targets", exact: true }).filter({ visible: true }),
    page.getByRole("link", { name: "Environment", exact: true }).filter({ visible: true }),
  ]) {
    await page.keyboard.press("Tab");
    check(
      "phone Settings list Tab order",
      await locator.evaluate((node) => node === document.activeElement)
    );
  }
  await page.keyboard.press("Enter");
  await page.waitForURL("**/settings/environment");
  await page.getByRole("combobox", { name: "Target" }).waitFor();
  check(
    "phone Settings list opens Environment",
    await page.getByRole("combobox", { name: "Target" }).isVisible()
  );
  await page.getByRole("button", { name: "Back to Settings", exact: true }).click();
  await page.waitForFunction(() => document.activeElement?.textContent?.includes("Environment"));
  report.checks.push("phone Environment back restores row focus");
  await page.keyboard.press("Tab");
  check(
    "phone Settings next Tab reaches Runtime",
    await page
      .getByRole("link", { name: "Runtime & stage", exact: true })
      .filter({ visible: true })
      .evaluate((node) => node === document.activeElement)
  );
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Configured defaults" }).waitFor();
  await page.getByRole("button", { name: "Back to Settings", exact: true }).click();
  await page.waitForFunction(() =>
    document.activeElement?.textContent?.includes("Runtime & stage")
  );
  report.checks.push("phone Runtime back restores row focus");
  await visit("environment");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() =>
    document.activeElement?.textContent?.includes("Skip to content")
  );
  await page.keyboard.press("Enter");
  check(
    "skip to main",
    await page.locator("main").evaluate((node) => node === document.activeElement)
  );
  await writeFile(summaryFile, "{SECRET_SENTINEL");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page
    .getByText("Couldn't refresh saved diagnostics. Showing the last available data.")
    .waitFor();
  check(
    "failed refresh retains saved time",
    (await page.locator("main").innerText()).includes("Jan 25")
  );
  await capture("environment-stale-390-dark");
  await visit("runtime");
  await page.getByText("Couldn't load saved diagnostics. Studio is unavailable.").waitFor();
  check(
    "partial failure preserves configured defaults",
    await page.getByRole("heading", { name: "Configured defaults" }).isVisible()
  );
  await capture("runtime-partial-failure-390-dark");
  await writeFile(summaryFile, JSON.stringify(summary));
  await visit("environment");
  await rm(summaryFile);
  const linkedFile = path.join(root, "linked-summary.json");
  await writeFile(linkedFile, JSON.stringify(summary));
  await symlink(linkedFile, summaryFile);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page
    .getByText("Couldn't refresh saved diagnostics. Showing the last available data.")
    .waitFor();
  await page.getByText("Details", { exact: true }).click();
  check(
    "linked summary refresh explains recovery",
    await page.getByText(/Linked files are not followed/).isVisible()
  );
  await capture("environment-linked-summary-390-dark");
  await visit("runtime");
  await page.getByText("Couldn't load saved diagnostics. Studio is unavailable.").waitFor();
  await page.getByText("Details", { exact: true }).click();
  check(
    "linked summary initial failure explains recovery",
    await page.getByText(/Linked files are not followed/).isVisible()
  );
  check(
    "linked summary preserves configured defaults",
    await page.getByRole("heading", { name: "Configured defaults" }).isVisible()
  );
  await capture("runtime-linked-summary-390-dark");
  await rm(summaryFile);
  for (const section of ["environment", "runtime"]) {
    await visit(section);
    await page.getByText("No saved diagnostics for this target.").waitFor();
    await capture(`${section}-missing-390-dark`);
  }
  await writeFile(summaryFile, JSON.stringify({ ...summary, presence: [] }));
  await visit("environment");
  check(
    "missing presence is Unknown",
    (await page.getByText("Unknown", { exact: true }).count()) === 9
  );
  await capture("environment-unknown-390-dark");
  await page.setViewportSize({ width: 390, height: 900 });
  await page.locator("main").evaluate((node) => {
    node.style.zoom = "2";
  });
  check(
    "200 percent zoom no page overflow",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  );
  check("no client runtime errors", errors.length === 0);
  check("no external requests", external.length === 0);
  await writeFile(path.join(out, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`${report.checks.length} checks; ${report.captures.length} screenshots`);
} finally {
  await browser?.close();
  if (child.exitCode === null && !child.signalCode) {
    child.kill("SIGINT");
    await once(child, "exit");
  }
  await rm(root, { recursive: true, force: true });
}
