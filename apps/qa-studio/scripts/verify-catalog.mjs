import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const app = path.resolve(import.meta.dirname, "..");
const out = path.join(app, "docs/evidence/1203");
await mkdir(out, { recursive: true });
const root = await mkdtemp(path.join(app, ".next/catalog-fixture-"));
const config = `projectId: catalog
timeZone: Asia/Taipei
defaults:
  budget: { actions: 30, minutes: 5 }
  record: [rrweb]
  setup: [{ hook: sign-in, params: { password: SECRET_SENTINEL } }]
targets:
  local:
    url: http://localhost:3000
    allow: [localhost]
    systems: { secrets: { token: SECRET_SENTINEL } }
  production:
    url: https://example.test
    allow: [example.test]
    prodSafeOnly: true
`;
const flow = `key: sign-in
name: Sign in and open the workspace
story: A reader signs in, opens a workspace and checks the project settings.
tags: [auth, smoke]
prod: safe
setup: []
budget: { actions: 18 }
actors:
  reader: { kind: user, role: Workspace reader, views: [browser] }
views:
  browser: { surface: testapp, start: 'https://user:password@example.test/home?token=URL_SENTINEL#fragment' }
steps:
  - { id: open, actor: reader, do: Open the sign-in page }
  - { id: credentials, actor: reader, after: open, do: Enter the fixture credentials }
  - { id: workspace, actor: reader, after: credentials, do: Open the workspace settings }
`;
const report = { checks: [], captures: [], node: process.version, browser: "" };
const check = (name, value) => {
  assert.ok(value, name);
  report.checks.push(name);
};
await writeFile(path.join(root, "config.yaml"), config);
await mkdir(path.join(root, "flows/smoke"), { recursive: true });
await writeFile(path.join(root, "flows/smoke/_suite.yaml"), "tier: T1\nbudget: { minutes: 2 }\n");
await writeFile(path.join(root, "flows/smoke/sign-in.flow.yaml"), flow);
await writeFile(
  path.join(root, "flows/smoke/long.flow.yaml"),
  flow
    .replace("key: sign-in", "key: long-name")
    .replace(
      "name: Sign in and open the workspace",
      `name: 長工作區名稱與繁體中文的檢查 ${"Workspace configuration ".repeat(8)}`
    )
    .replace("prod: safe", "prod: never")
);
await writeFile(path.join(root, "flows/smoke/broken.flow.yaml"), "name: [SECRET_SENTINEL");
await writeFile(
  path.join(root, "flows/smoke/evil.flow.ts"),
  'throw Error("SECRET_SENTINEL"); export default {};'
);
await mkdir(path.join(root, "runs/run-passed"), { recursive: true });
await writeFile(
  path.join(root, "runs/run-passed/run.json"),
  JSON.stringify({
    run: {
      id: "run-passed",
      flow: "sign-in",
      startedAt: 1000,
      metadata: { executionSnapshot: { secret: "SECRET_SENTINEL" } },
    },
    eventIndex: { bytes: 0, count: 0, lastSeq: 0, lastT: 0 },
    result: { verdict: "passed", finishedAt: 2000 },
  })
);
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
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.setFixedTime(new Date("2026-10-26T01:40:00Z"));
  let release;
  let hold = true;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/projects/catalog/flows/*?*", async (route) => {
    if (hold && route.request().headers().rsc === "1") await gate;
    await route.continue();
  });
  await page.goto(bootstrap);
  await page.waitForURL("**/projects/catalog/runs");
  async function visit(route) {
    await page.goto(`${origin}/projects/catalog/${route}`);
    await page.getByRole("heading", { level: 1 }).waitFor({ state: "attached" });
    await page.evaluate(() => document.fonts.ready);
  }
  async function capture(name, axe = true) {
    check(
      `${name} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    check(
      `${name} no secrets in DOM`,
      !/SECRET_SENTINEL|URL_SENTINEL|user:password/.test(await page.content())
    );
    if (axe) {
      const result = await new AxeBuilder({ page }).analyze();
      assert.deepEqual(
        result.violations
          .filter((item) => ["serious", "critical"].includes(item.impact))
          .map((item) => ({ id: item.id, targets: item.nodes.map((node) => node.target) })),
        [],
        `${name} axe`
      );
      report.checks.push(`${name} axe`);
    }
    await page.screenshot({
      path: path.join(out, `${name}.png`),
      fullPage: true,
      animations: "disabled",
    });
    report.captures.push(`${name}.png`);
  }
  await visit("flows");
  check(
    "broken flow isolated",
    await page.getByRole("link", { name: "flows/smoke/broken.flow.yaml", exact: true }).isVisible()
  );
  const good = page.getByRole("link", { name: "Sign in and open the workspace", exact: true });
  const detail = await good.getAttribute("href");
  check("stable flow identifier", /\/flows\/[a-f0-9]{64}$/.test(detail));
  await page.getByLabel("Search flows", { exact: true }).fill("sign in");
  await page.getByLabel("Tag", { exact: true }).selectOption("auth");
  const navigation = good.click();
  await page.getByLabel("Loading page", { exact: true }).waitFor();
  for (const width of [390, 1280])
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(
        (value) => document.documentElement.setAttribute("data-theme", value),
        theme
      );
      await capture(`loading-${width}-${theme}`);
    }
  hold = false;
  release();
  await navigation;
  await page.getByRole("tab", { name: "Definition", exact: true }).waitFor();
  check(
    "source precedence",
    (await page.locator("main").innerText()).includes("flows/smoke/_suite.yaml at budget.minutes")
  );
  check(
    "safe view URL",
    (await page.locator("main").innerText()).includes("https://example.test/home")
  );
  const definitionTab = page.getByRole("tab", { name: "Definition", exact: true });
  await definitionTab.focus();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("tab", { name: "Runs", exact: false }).waitFor();
  await page.waitForFunction(() =>
    document.querySelector("[role=tab][data-state=active]")?.textContent?.startsWith("Runs")
  );
  check("arrow switches tab", await page.getByRole("link", { name: /run-passed/ }).isVisible());
  check(
    "history uses scoped run link",
    (await page.getByRole("link", { name: /run-passed/ }).getAttribute("href")) ===
      "/projects/catalog/runs/run-passed"
  );
  await page.getByRole("link", { name: "Flows", exact: true }).last().click();
  check(
    "return preserves search",
    (await page.getByLabel("Search flows").inputValue()) === "sign in"
  );
  check(
    "return preserves tag",
    (await page.getByLabel("Tag", { exact: true }).inputValue()) === "auth"
  );
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByLabel("Target", { exact: true }).selectOption("production");
  await page.getByRole("link", { name: /長工作區/ }).waitFor({ state: "hidden" });
  check(
    "production target filters policy",
    (await page.getByRole("link", { name: /長工作區/ }).count()) === 0
  );
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.getByRole("button", { name: /flows\/smoke/ }).click();
  check(
    "suite disclosure collapsed",
    (await page.getByRole("button", { name: /flows\/smoke/ }).getAttribute("aria-expanded")) ===
      "false"
  );
  await page.getByRole("button", { name: /flows\/smoke/ }).click();
  for (const route of ["flows", detail.replace("/projects/catalog/", ""), "settings/config"]) {
    for (const headers of [{}, { RSC: "1" }]) {
      const response = await context.request.get(`${origin}/projects/catalog/${route}`, {
        headers,
      });
      check(
        `${route} ${headers.RSC ? "RSC" : "HTML"} safe projection`,
        response.ok() && !/SECRET_SENTINEL|URL_SENTINEL|user:password/.test(await response.text())
      );
    }
  }
  for (const width of [390, 1024, 1280, 1440])
    for (const theme of ["light", "dark"]) {
      await context.addCookies([{ name: "cv-theme", value: theme, url: origin }]);
      await page.setViewportSize({ width, height: 900 });
      for (const [name, route] of [
        ["flows", "flows"],
        ["detail", detail.replace("/projects/catalog/", "")],
        ["history", `${detail.replace("/projects/catalog/", "")}?tab=runs`],
        ["settings", "settings"],
        ["config", "settings/config"],
      ]) {
        await visit(route);
        check(
          `${name} ${width} ${theme} theme`,
          (await page.locator("html").getAttribute("data-theme")) === theme
        );
        if (width === 390) {
          check(
            `${name} phone navigation`,
            (await page.getByRole("navigation", { name: "Project tabs" }).isVisible()) ===
              ["flows", "settings"].includes(name)
          );
          if (["detail", "history", "config"].includes(name)) {
            const back = page.getByRole("button", {
              name: name === "config" ? "Back to Settings" : "Back to Flows",
            });
            const box = await back.boundingBox();
            check(`${name} back target`, box.width >= 44 && box.height >= 44);
          }
        }
        await capture(`${name}-${width}-${theme}`);
      }
      if (width === 390 || width === 1280) {
        await visit("flows?q=nothing-matches");
        await capture(`filtered-empty-${width}-${theme}`);
        await visit(detail.replace("/projects/catalog/", ""));
        await writeFile(path.join(root, "config.yaml"), "projectId: [SECRET_SENTINEL");
        await page.getByRole("button", { name: "Refresh", exact: true }).click();
        await page
          .getByText("Couldn't refresh flows. Showing the last available data.", { exact: true })
          .waitFor();
        check(
          "stale keeps definition",
          await page.getByRole("heading", { name: "Steps", exact: true }).isVisible()
        );
        await capture(`stale-${width}-${theme}`);
        await page.reload();
        await page
          .getByText("Couldn't load flows. Studio is unavailable.", { exact: true })
          .waitFor();
        await capture(`error-${width}-${theme}`);
        await writeFile(path.join(root, "config.yaml"), config);
        await page.getByRole("button", { name: "Retry", exact: true }).click();
        await page.getByRole("heading", { name: "Steps", exact: true }).waitFor();
      }
    }
  await page.setViewportSize({ width: 390, height: 700 });
  await visit("flows?q=sign");
  await page.getByRole("link", { name: "Sign in and open the workspace", exact: true }).click();
  await page.getByRole("button", { name: "Back to Flows" }).click();
  await page.getByLabel("Search flows").waitFor();
  check(
    "phone back preserves search",
    (await page.getByLabel("Search flows").inputValue()) === "sign"
  );
  await page.waitForFunction(() =>
    [...document.querySelectorAll("main a")].some(
      (node) => node.textContent.includes("Sign in and open") && node === document.activeElement
    )
  );
  check(
    "phone back restores focus",
    await page
      .getByRole("link", { name: "Sign in and open the workspace", exact: true })
      .evaluate((node) => node === document.activeElement)
  );
  await visit("flows");
  await page.evaluate(() => window.scrollTo(0, 200));
  await page.getByRole("link", { name: "Sign in and open the workspace", exact: true }).click();
  const savedScroll = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem("studio-return:catalog")).scroll
  );
  await page.getByRole("button", { name: "Back to Flows" }).click();
  await page.waitForFunction((y) => window.scrollY === y, savedScroll);
  check("phone back restores scroll", (await page.evaluate(() => window.scrollY)) === savedScroll);
  await visit("settings");
  await page.getByRole("link", { name: "Config and targets", exact: true }).click();
  await page.getByRole("button", { name: "Back to Settings" }).click();
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll("main a")].some(
      (node) => node.textContent.includes("Config and targets") && node === document.activeElement
    )
  );
  check(
    "settings back restores focus",
    await page
      .getByRole("link", { name: "Config and targets", exact: true })
      .evaluate((node) => node === document.activeElement)
  );
  await rm(path.join(root, "flows/smoke/sign-in.flow.yaml"));
  await visit(`${detail.replace("/projects/catalog/", "")}?tab=runs`);
  check(
    "deleted definition retains history",
    await page.getByRole("link", { name: /run-passed/ }).isVisible()
  );
  await page.getByRole("tab", { name: "Definition", exact: true }).click();
  await page.getByText("Definition unavailable.", { exact: true }).waitFor();
  await capture("removed-definition-390-dark");
  await rm(path.join(root, "flows"), { recursive: true });
  await rm(path.join(root, "runs"), { recursive: true });
  await visit("flows");
  await page.getByText("No flows yet.", { exact: true }).waitFor();
  await capture("empty-390-dark");
  await rm(path.join(root, "config.yaml"));
  await page.reload();
  await page.getByText("No catalog available.", { exact: true }).waitFor();
  await capture("missing-390-dark");
  check("no client runtime errors", errors.length === 0);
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
