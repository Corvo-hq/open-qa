import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
const app = path.resolve(import.meta.dirname, "..");
const out = path.join(app, "docs/evidence/1065");
await mkdir(out, { recursive: true });
const root = await mkdtemp(path.join(app, ".next/draft-fixture-"));
await writeFile(path.join(root, "config.yaml"), "projectId: drafts\ntimeZone: Asia/Taipei\n");
await mkdir(path.join(root, "drafts"));
await writeFile(
  path.join(root, "drafts/sign-in.flow.yaml"),
  `key: issue-42
name: Sign in and open the workspace
story: A visitor wants to sign in and see their workspace.
status: draft
prod: never
budget: { actions: 20, minutes: 3 }
actors:
  visitor: { kind: user, views: [page] }
views:
  page: { surface: web, owner: visitor, start: / }
steps:
  - id: sign-in
    actor: visitor
    do: Sign in and open the workspace
    expect:
      - web.visible: { text: Welcome }
`
);
const child = spawn(
  process.execPath,
  [path.join(app, "scripts/launch.mjs"), "--root", root, "--no-open"],
  { cwd: app, stdio: ["ignore", "pipe", "pipe"] }
);
let browser;
const report = { checks: [], captures: [] };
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
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
    locale: "en-US",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(bootstrap);
  await page.waitForURL("**/projects/drafts/runs");
  for (const theme of ["light", "dark"]) {
    await page.goto(`${new URL(bootstrap).origin}/projects/drafts/flows`);
    await page.getByRole("heading", { level: 1, name: "Flows" }).waitFor();
    await page.evaluate((value) => {
      document.documentElement.setAttribute("data-theme", value);
      localStorage.setItem("cv-theme", value);
    }, theme);
    for (const screen of ["list", "detail"]) {
      if (screen === "detail")
        await page
          .getByRole("link", { name: "Sign in and open the workspace", exact: true })
          .filter({ visible: true })
          .click();
      await page.getByText("Draft", { exact: true }).filter({ visible: true }).waitFor();
      await page.getByText("Not run", { exact: true }).filter({ visible: true }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true
      );
      const axe = await new AxeBuilder({ page }).analyze();
      assert.deepEqual(
        axe.violations.filter((item) => ["serious", "critical"].includes(item.impact)),
        []
      );
      const name = `draft-${screen}-390-${theme}.png`;
      await page.screenshot({ path: path.join(out, name), fullPage: true, animations: "disabled" });
      report.captures.push(name);
      report.checks.push(
        `${screen} ${theme}: draft and run status distinct, no overflow, axe serious/critical zero`
      );
    }
  }
  assert.deepEqual(errors, []);
  await writeFile(path.join(out, "verification.json"), JSON.stringify(report, null, 2) + "\n");
} finally {
  await browser?.close();
  if (child.exitCode === null) {
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    await exit;
  }
  await rm(root, { recursive: true, force: true });
}
