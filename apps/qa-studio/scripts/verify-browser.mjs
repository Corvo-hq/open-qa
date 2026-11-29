import { spawn, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const app = path.resolve(import.meta.dirname, "..");
const out = process.env.STUDIO_EVIDENCE_DIR ?? path.join(app, "docs/evidence/1202");
await mkdir(out, { recursive: true });
const fixture = await mkdtemp(path.join(app, ".next/fixture-"));
const children = [];
const report = {
  node: process.version,
  platform: process.platform,
  pnpm: execFileSync("pnpm", ["--version"], { encoding: "utf8" }).trim(),
  revision:
    process.env.STUDIO_EVIDENCE_REVISION ??
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  checks: [],
  captures: [],
  readyMs: [],
};
const check = (name, condition) => {
  assert.ok(condition, name);
  report.checks.push(name);
};
async function start(projectId) {
  const root = path.join(fixture, projectId);
  await mkdir(root);
  await writeFile(path.join(root, "config.yaml"), `projectId: ${projectId}\n`);
  const child = spawn(
    process.execPath,
    [path.join(app, "scripts/launch.mjs"), "--root", root, "--no-open"],
    { cwd: app, stdio: ["ignore", "pipe", "pipe"] }
  );
  children.push(child);
  let output = "";
  let stderr = "";
  child.stderr.on("data", (data) => {
    stderr += data;
  });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Launcher timeout")), 35000);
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
  report.readyMs.push(Number(output.match(/ready in (\d+) ms/)[1]));
  return { child, url, origin: new URL(url).origin, root };
}
const browser = await chromium.launch({ headless: true });
try {
  const a = await start("project-a"),
    b = await start("project-b");
  report.browser = browser.version();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    hasTouch: true,
    timezoneId: "Asia/Taipei",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  async function visit(url) {
    await page.goto(url);
    await page.getByRole("heading", { level: 1 }).waitFor();
    if (new URL(page.url()).pathname.endsWith("/runs")) {
      await page.getByText("No runs yet.", { exact: true }).waitFor();
    }
  }
  await page.clock.setFixedTime(new Date("2026-10-26T01:40:00Z"));
  check(
    "anonymous HTML denied",
    (await context.request.get(`${a.origin}/projects/project-a/runs`)).status() === 401
  );
  check(
    "anonymous asset denied",
    (await context.request.get(`${a.origin}/_next/static/missing.js`)).status() === 401
  );
  check(
    "forged principal denied",
    (
      await context.request.get(`${a.origin}/projects/project-a/runs`, {
        headers: { "x-studio-principal": "local-owner", "x-studio-project": "project-a" },
      })
    ).status() === 401
  );
  await visit(a.url);
  await page.waitForURL("**/projects/project-a/runs");
  check("bootstrap removed", !page.url().includes("#"));
  check("empty runs", await page.getByText("No runs yet.", { exact: true }).isVisible());
  check(
    "browse same project",
    (await page.getByRole("link", { name: "Browse flows" }).getAttribute("href")) ===
      "/projects/project-a/flows"
  );
  await visit(b.url);
  await page.waitForURL("**/projects/project-b/runs");
  const cookies = (await context.cookies()).filter((cookie) =>
    cookie.name.startsWith("cv-studio-")
  );
  check(
    "two named sessions coexist",
    cookies.length === 2 &&
      cookies.every((cookie) => cookie.httpOnly && cookie.sameSite === "Strict")
  );
  await visit(`${a.origin}/projects/project-a/runs`);
  check(
    "first instance still logged in",
    await page.getByText("No runs yet.", { exact: true }).isVisible()
  );
  check(
    "cross project denied",
    (await context.request.get(`${a.origin}/projects/project-b/runs`)).status() === 404
  );
  check(
    "cross origin denied",
    (
      await context.request.get(`${a.origin}/projects/project-a/runs`, {
        headers: { Origin: "https://evil.example" },
      })
    ).status() === 403
  );
  check(
    "cross site denied",
    (
      await context.request.get(`${a.origin}/projects/project-a/runs`, {
        headers: { "Sec-Fetch-Site": "cross-site" },
      })
    ).status() === 403
  );
  check(
    "forged Host denied",
    (
      await context.request.get(`${a.origin}/projects/project-a/runs`, {
        headers: { Host: "evil.example" },
      })
    ).status() === 403
  );
  check(
    "external next denied",
    (await context.request.get(`${a.origin}/?next=https://evil.example`)).status() === 403
  );
  check(
    "nonce cannot replay",
    (
      await context.request.post(`${a.origin}/session`, {
        headers: { Origin: a.origin },
        data: { nonce: new URL(a.url).hash.slice(1) },
      })
    ).status() === 403
  );
  const rootRedirect = await context.request.get(`${a.origin}/?t=1234&view=view-a`, {
    maxRedirects: 0,
  });
  check(
    "root 307 retains legal query",
    rootRedirect.status() === 307 &&
      rootRedirect.headers().location.endsWith("/projects/project-a/runs?t=1234&view=view-a")
  );
  const legacy = await context.request.get(
    `${a.origin}/runs/run-a?t=1234&view=view-a&token=discard`,
    { maxRedirects: 0 }
  );
  check(
    "legacy 308 filters query",
    legacy.status() === 308 &&
      legacy.headers().location.endsWith("/projects/project-a/runs/run-a?t=1234&view=view-a")
  );
  for (const route of [
    "/projects/project-b/runs/run-a/artifacts/x",
    "/projects/project-a/runs/run-a/artifacts/secret",
    "/.qa/config.yaml",
  ])
    check(
      `private resource denied ${route}`,
      (await context.request.get(a.origin + route)).status() === 404
    );
  const isolated = await browser.newContext();
  await isolated.addCookies([{ ...cookies[0], name: cookies[1].name }]);
  check(
    "other instance signature denied",
    (await isolated.request.get(`${b.origin}/projects/project-b/runs`)).status() === 401
  );
  await isolated.close();
  await visit(`${a.origin}/projects/project-a/settings`);
  await page.keyboard.press("Tab");
  check(
    "skip first",
    await page
      .getByRole("link", { name: "Skip to content" })
      .evaluate((node) => node === document.activeElement)
  );
  check(
    "visible 2px keyboard focus",
    await page
      .getByRole("link", { name: "Skip to content" })
      .evaluate((node) => getComputedStyle(node).outlineWidth === "2px")
  );
  await page.keyboard.press("Enter");
  check(
    "skip reaches main",
    await page.locator("main").evaluate((node) => node === document.activeElement)
  );
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  check(
    "menu shortcut alternative",
    await page.getByRole("heading", { name: "Keyboard shortcuts" }).isVisible()
  );
  await page.keyboard.press("Escape");
  check(
    "dialog restores focus",
    await page
      .getByRole("button", { name: "Menu", exact: true })
      .evaluate((node) => node === document.activeElement)
  );
  await page.keyboard.press("?");
  check("question shortcut", await page.getByRole("dialog").isVisible());
  for (let i = 0; i < 12; i++) await page.keyboard.press("Tab");
  check(
    "dialog traps focus",
    await page.getByRole("dialog").evaluate((node) => node.contains(document.activeElement))
  );
  await page.keyboard.press("Shift+Tab");
  check(
    "dialog reverse tab stays inside",
    await page.getByRole("dialog").evaluate((node) => node.contains(document.activeElement))
  );
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  for (const width of [390, 767, 768, 1024, 1279, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    check(
      `tabs breakpoint ${width}`,
      (await page.getByRole("navigation", { name: "Project tabs" }).isVisible()) === width < 768
    );
    check(
      `no overflow ${width}`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
  }
  await page.setViewportSize({ width: 390, height: 900 });
  const tabs = page.getByRole("navigation", { name: "Project tabs" });
  for (const link of await tabs.getByRole("link").all()) {
    const box = await link.boundingBox();
    check("phone tab target >=44px", box.width >= 44 && box.height >= 44);
  }
  check(
    "safe-area fallback padding",
    await tabs.evaluate((node) => parseFloat(getComputedStyle(node).paddingBottom) >= 12)
  );
  check(
    "content clears tab bar",
    await page
      .locator(".studio-content")
      .evaluate((node) => parseFloat(getComputedStyle(node).paddingBottom) >= 65)
  );
  check(
    "viewport fit cover",
    (await page.locator('meta[name="viewport"]').getAttribute("content")).includes(
      "viewport-fit=cover"
    )
  );
  await page.setViewportSize({ width: 390, height: 600 });
  await page.waitForFunction(
    () => document.documentElement.style.getPropertyValue("--app-h") === "600px"
  );
  check("visual viewport resize", true);
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  check(
    "200% CSS zoom no overflow",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  );
  await page.evaluate(() => {
    document.documentElement.style.zoom = "";
  });
  for (const width of [390, 1024, 1280, 1440])
    for (const theme of ["light", "dark"]) {
      await context.addCookies([{ name: "cv-theme", value: theme, url: a.origin }]);
      await page.setViewportSize({ width, height: 900 });
      let runsTitleY;
      for (const section of ["runs", "flows", "settings", "design"]) {
        await visit(`${a.origin}/projects/project-a/${section}`);
        await page.evaluate(() => document.fonts.ready);
        check(
          `${width} ${theme} ${section} theme boot`,
          (await page.locator("html").getAttribute("data-theme")) === theme
        );
        check(
          `${width} ${theme} ${section} no overflow`,
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
        );
        const titleY = (await page.getByRole("heading", { level: 1 }).boundingBox()).y;
        if (section === "runs") runsTitleY = titleY;
        if (section === "settings")
          check(`${width} ${theme} aligned titles`, titleY === runsTitleY);
        if (section === "design") {
          check(
            `${width} ${theme} selected theme`,
            (await page
              .getByRole("button", { name: theme === "light" ? "Light" : "Dark", exact: true })
              .getAttribute("aria-pressed")) === "true"
          );
          if (width >= 768) {
            await page.evaluate(() => scrollTo(0, 400));
            check(
              `${width} ${theme} menu scrolls away`,
              (await page.getByRole("button", { name: "Menu", exact: true }).boundingBox()).y < 0
            );
            await page.evaluate(() => scrollTo(0, 0));
          }
        }
        const axe = await new AxeBuilder({ page }).analyze();
        const violations = axe.violations.filter((v) => ["serious", "critical"].includes(v.impact));
        assert.deepEqual(
          violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })),
          [],
          `${width} ${theme} ${section} axe`
        );
        report.checks.push(`${width} ${theme} ${section} axe`);
        const file = `${section}-${width}-${theme}.png`;
        await page.screenshot({
          path: path.join(out, file),
          fullPage: true,
          animations: "disabled",
        });
        report.captures.push(file);
      }
    }
  for (const width of [390, 1024, 1440])
    for (const theme of ["light", "dark"]) {
      await context.addCookies([{ name: "cv-theme", value: theme, url: a.origin }]);
      await page.setViewportSize({ width, height: 900 });
      await visit(`${a.origin}/projects/project-a/design`);
      const trigger = page.getByRole("button", { name: "Open Details", exact: true });
      await trigger.focus();
      await page.keyboard.press("Enter");
      const sheet = page.getByRole("dialog", { name: "Details", exact: true });
      await sheet.waitFor();
      check(
        `${width} ${theme} sheet initial focus`,
        await sheet.evaluate((node) => node.contains(document.activeElement))
      );
      for (const key of ["Tab", "Tab", "Shift+Tab", "Shift+Tab"]) await page.keyboard.press(key);
      check(
        `${width} ${theme} sheet traps focus`,
        await sheet.evaluate((node) => node.contains(document.activeElement))
      );
      check(
        `${width} ${theme} sheet scroll body`,
        await sheet
          .locator('[data-slot="sheet-body"]')
          .evaluate((node) => node.scrollHeight > node.clientHeight)
      );
      await sheet.locator('[data-slot="sheet-body"]').focus();
      check(
        `${width} ${theme} sheet body keyboard focus`,
        await sheet
          .locator('[data-slot="sheet-body"]')
          .evaluate((node) => node === document.activeElement)
      );
      await page.keyboard.press("ArrowDown");
      await page.waitForFunction(
        () => document.querySelector('[data-slot="sheet-body"]').scrollTop > 0
      );
      report.checks.push(`${width} ${theme} sheet keyboard scroll`);
      await sheet.locator('[data-slot="sheet-body"]').evaluate((node) => {
        node.scrollTop = 0;
      });
      await sheet.focus();
      check(
        `${width} ${theme} sheet no overflow`,
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
      );
      const axe = await new AxeBuilder({ page }).analyze();
      assert.deepEqual(
        axe.violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => v.id),
        []
      );
      report.checks.push(`${width} ${theme} sheet axe`);
      const file = `sheet-${width}-${theme}.png`;
      await page.screenshot({ path: path.join(out, file), fullPage: true, animations: "disabled" });
      report.captures.push(file);
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "hidden" });
      check(
        `${width} ${theme} sheet restores focus`,
        await trigger.evaluate((node) => node === document.activeElement)
      );
    }
  for (const width of [390, 1280])
    for (const theme of ["light", "dark"]) {
      await context.addCookies([{ name: "cv-theme", value: theme, url: a.origin }]);
      await page.setViewportSize({ width, height: 900 });
      const legacyResponse = await page.goto(`${a.origin}/runs/run-a?t=1234`);
      check(`${width} ${theme} legacy browser run route`, legacyResponse.status() === 200);
      check(
        `${width} ${theme} legacy 308 destination`,
        page.url().endsWith("/projects/project-a/runs/run-a?t=1234")
      );
      const response = await page.goto(`${a.origin}/projects/project-a/settings/unavailable`);
      check(`${width} ${theme} unavailable browser 404`, response.status() === 404);
      check(
        `${width} ${theme} unavailable copy`,
        await page.getByRole("heading", { name: "Page not available.", exact: true }).isVisible()
      );
      check(
        `${width} ${theme} unavailable no script`,
        (await page.locator("script").count()) === 0
      );
      check(
        `${width} ${theme} unavailable no overflow`,
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
      );
      check(
        `${width} ${theme} unavailable theme`,
        (await page.locator("html").getAttribute("data-theme")) === theme
      );
      const axe = await new AxeBuilder({ page }).analyze();
      assert.deepEqual(
        axe.violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => v.id),
        []
      );
      report.checks.push(`${width} ${theme} unavailable axe`);
      const api = await context.request.get(`${a.origin}/projects/project-a/settings/unavailable`, {
        headers: { Accept: "application/json" },
      });
      check(
        `${width} ${theme} unavailable API JSON`,
        api.status() === 404 && (await api.json()).error === "not_accessible"
      );
      const file = `unavailable-${width}-${theme}.png`;
      await page.screenshot({ path: path.join(out, file), fullPage: true });
      report.captures.push(file);
    }
  await visit(`${a.origin}/projects/project-a/design`);
  const anonymous = await browser.newContext({ reducedMotion: "reduce" });
  const expiredPage = await anonymous.newPage();
  for (const width of [390, 1280])
    for (const theme of ["light", "dark"]) {
      await anonymous.addCookies([{ name: "cv-theme", value: theme, url: a.origin }]);
      await expiredPage.setViewportSize({ width, height: 900 });
      const response = await expiredPage.goto(`${a.origin}/projects/project-a/runs`);
      check(`${width} ${theme} real signed-out 401`, response.status() === 401);
      check(
        `${width} ${theme} real signed-out copy`,
        await expiredPage
          .getByText("Session expired. Open the new URL from the CLI.", { exact: true })
          .isVisible()
      );
      check(
        `${width} ${theme} real signed-out no script`,
        (await expiredPage.locator("script").count()) === 0
      );
      check(
        `${width} ${theme} real signed-out no overflow`,
        await expiredPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
      );
      const file = `signed-out-${width}-${theme}.png`;
      await expiredPage.screenshot({ path: path.join(out, file), fullPage: true });
      report.captures.push(file);
    }
  await anonymous.close();
  await context.addCookies([{ name: "cv-theme", value: "system", url: a.origin }]);
  await page.emulateMedia({ colorScheme: "light" });
  await page.reload();
  check("system boots light", (await page.locator("html").getAttribute("data-theme")) === "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  check("system follows OS", true);
  check(
    "system preference stays selected",
    (await page
      .getByRole("button", { name: "System", exact: true })
      .getAttribute("aria-pressed")) === "true"
  );
  await page.getByRole("button", { name: "Light", exact: true }).click();
  check(
    "theme selection updates",
    (await page
      .getByRole("button", { name: "Light", exact: true })
      .getAttribute("aria-pressed")) === "true"
  );
  await page.getByRole("button", { name: "Dark", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 900 });
  await visit(`${a.origin}/projects/project-a/design`);
  for (const state of ["Loading", "Error", "Stale", "Offline", "Signed out", "Long text"]) {
    await page.getByLabel("State", { exact: true }).selectOption(state);
    if (state === "Loading") await page.locator('[aria-busy="true"]').waitFor();
    const file = `state-${state.toLowerCase().replaceAll(" ", "-")}-390.png`;
    await page.screenshot({ path: path.join(out, file), animations: "disabled" });
    report.captures.push(file);
    check(
      `state ${state} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
  }
  await visit(`${a.origin}/projects/project-a/settings/config`);
  await writeFile(path.join(a.root, "config.yaml"), "projectId: [broken");
  await page.reload();
  await page.getByRole("alert").filter({ hasText: "Couldn't load config" }).waitFor();
  check(
    "settings error retains navigation",
    (await page.getByRole("alert").filter({ hasText: "Couldn't load config" }).isVisible()) &&
      (await page.getByRole("button", { name: "Back to Settings" }).isVisible())
  );
  await page.screenshot({ path: path.join(out, "settings-error-390.png"), fullPage: true });
  report.captures.push("settings-error-390.png");
  await writeFile(path.join(a.root, "config.yaml"), "projectId: project-a\n");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("No targets configured.", { exact: true }).waitFor();
  a.child.kill("SIGINT");
  await once(a.child, "exit");
  check(
    "SIGINT leaves sibling alive",
    (await context.request.get(`${b.origin}/projects/project-b/runs`)).status() === 200
  );
  await context.close();
  report.build = JSON.parse(await readFile(path.join(app, ".next/studio-manifest.json"), "utf8"));
  await writeFile(path.join(out, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(
    `Passed ${report.checks.length} browser checks; ${report.captures.length} screenshots`
  );
} finally {
  await browser.close();
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode === null && !child.signalCode) {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
    })
  );
  await rm(fixture, { recursive: true, force: true });
}
