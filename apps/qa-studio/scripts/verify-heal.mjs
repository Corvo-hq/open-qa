import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, writeFile, cp, rm } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
const app = path.resolve(import.meta.dirname, ".."),
  repo = path.resolve(app, "../..");
const cache = process.env.QA_STUDIO_EVIDENCE_TMP;
const out = process.env.STUDIO_EVIDENCE_DIR;
if (!cache || !out)
  throw new Error("Set QA_STUDIO_EVIDENCE_TMP and STUDIO_EVIDENCE_DIR to disk directories");
await mkdir(cache, { recursive: true });
await mkdir(out, { recursive: true });
const parent = await mkdtemp(path.join(cache, "heal-")),
  root = path.join(parent, "demo");
await promisify(execFile)(process.execPath, ["apps/qa/src/cli.ts", "demo-data", root], {
  cwd: repo,
});
// Legacy and unavailable evidence are independent of recording availability.
const legacy = path.join(root, "runs/legacy");
await cp(path.join(root, "runs/demo-heal-known"), legacy, { recursive: true });
const metadata = JSON.parse(await readFile(path.join(legacy, "run.json"), "utf8"));
const events = (await readFile(path.join(legacy, "events.ndjson"), "utf8"))
  .trim()
  .split("\n")
  .map(JSON.parse);
for (const event of events) {
  if (event.kind === "usage") {
    delete event.source;
    delete event.billing;
  }
  if (event.kind === "heal_result") {
    delete event.runtime;
    delete event.model;
    delete event.modelAccess;
  }
}
const log = events.map((e) => JSON.stringify(e) + "\n").join("");
metadata.run.id = "legacy";
metadata.run.flow =
  "Demo — legacy heal with a long synthetic flow name that wraps across multiple lines";
metadata.eventIndex.bytes = Buffer.byteLength(log);
await writeFile(path.join(legacy, "run.json"), JSON.stringify(metadata));
await writeFile(path.join(legacy, "events.ndjson"), log);
await rm(path.join(legacy, "stage/shots/before.png"));
await writeFile(path.join(legacy, "stage/shots/after.png"), "invalid image");
await promisify(execFile)(
  process.execPath,
  [
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    'import { generateReport } from "./src/report/generate.ts"; await generateReport(process.argv[1], "legacy");',
    root,
  ],
  { cwd: path.join(repo, "apps/qa") }
);
const result = { checks: [], captures: [], node: process.version, browser: "" };
const check = (name, value) => {
  assert.ok(value, name);
  result.checks.push(name);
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
    child.stderr.on("data", (c) => (errors += c));
    child.stdout.on("data", (c) => {
      output += c;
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
  browser = await chromium.launch();
  result.browser = browser.version();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  const page = await context.newPage(),
    errors = [],
    external = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    if (/^https?:/.test(r.url()) && !r.url().startsWith(origin)) external.push(r.url());
  });
  await page.goto(bootstrap);
  await page.waitForURL("**/projects/studio-demo/runs");
  const visit = (id = "") => page.goto(`${origin}/projects/studio-demo/runs${id ? `/${id}` : ""}`);
  const capture = async (name, theme) => {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.evaluate(() => document.fonts.ready);
    check(
      `${name} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    const axe = await new AxeBuilder({ page }).analyze();
    const bad = axe.violations.filter((v) => ["serious", "critical"].includes(v.impact));
    if (bad.length)
      console.error(
        JSON.stringify(bad.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })))
      );
    check(`${name} axe`, bad.length === 0);
    await page.evaluate(() => {
      document.activeElement?.blur();
      window.scrollTo(0, 0);
    });
    await page.screenshot({ path: path.join(out, `${name}.png`), fullPage: true });
    result.captures.push(`${name}.png`);
  };
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 1000 });
      await visit();
      await page
        .getByRole("link", { name: "Demo — Self-heal · Cost unknown", exact: true })
        .waitFor();
      check(
        `list ${width}/${theme} unknown subtotal`,
        (await page.locator("main").innerText()).includes("Cost unknown (known subtotal $0.002000)")
      );
      check(
        `list ${width}/${theme} heal marker`,
        (await page.locator("main").innerText()).includes("Healed")
      );
      const listText = await page.locator("main").innerText();
      check(
        `list ${width}/${theme} split billing`,
        listText.includes("Main flow Subscription") && listText.includes("Self-heal API $0.006508")
      );
      const rowFor = (id) =>
        page.locator(width === 1440 ? `tr[data-run-id="${id}"]` : `li:has(a[href$="/runs/${id}"])`);
      check(
        `list ${width}/${theme} absent usage is not legacy`,
        !(await rowFor("demo-passed").innerText()).includes("Recorded usage")
      );
      check(
        `list ${width}/${theme} legacy has no empty main group`,
        !(await rowFor("legacy").innerText()).includes("Main flow")
      );
      if (width === 1440) {
        for (const id of ["demo-heal-known", "legacy"]) {
          const row = rowFor(id);
          const link = await row.getByRole("link").boundingBox();
          const badge = await row.getByText("Healed", { exact: true }).boundingBox();
          check(`list ${theme} ${id} badge spacing`, badge.x >= link.x + link.width + 8);
          if (id === "legacy") {
            check(`list ${theme} long name wraps`, link.height > 50);
            check(
              `list ${theme} wrapped name aligns with usage`,
              Math.abs(
                link.x -
                  (
                    await row
                      .getByText("Recorded usage (source not recorded)", { exact: false })
                      .first()
                      .boundingBox()
                  ).x
              ) < 1
            );
          }
        }
      }
      await capture(`runs-${width}-${theme}`, theme);
      if (width === 390)
        check(
          `list ${width}/${theme} complete usage rows`,
          await page
            .getByRole("list", { name: "Recorded runs" })
            .evaluate((list) =>
              [...list.children].every((row) => row.scrollHeight <= row.clientHeight)
            )
        );
      for (const variant of ["known", "unknown"]) {
        await visit(`demo-heal-${variant}`);
        await page.getByRole("heading", { name: "Self-heal", exact: true }).waitFor();
        const evidence = page.getByRole("region", { name: "Self-heal", exact: true });
        await evidence.getByRole("img").first().scrollIntoViewIfNeeded();
        await page.waitForFunction(() =>
          [...document.querySelectorAll('img[alt*="healing:"]')].every(
            (img) => img.complete && img.naturalWidth > 0
          )
        );
        check(
          `${variant} ${width}/${theme} cache and identity`,
          (await evidence.innerText()).includes("Cache pending v2") &&
            (await evidence.innerText()).includes("demo-flash-model (synthetic)")
        );
        check(
          `${variant} ${width}/${theme} cost`,
          (await page.getByRole("region", { name: "Usage", exact: true }).innerText()).includes(
            variant === "known" ? "$0.006508" : "Cost unknown (known subtotal $0.002000)"
          )
        );
        const usageText = await page
          .getByRole("region", { name: "Usage", exact: true })
          .innerText();
        check(
          `${variant} ${width}/${theme} split tokens`,
          usageText.includes("Main flow Subscription") &&
            usageText.includes("Input 800") &&
            usageText.includes("Self-heal API") &&
            usageText.includes(variant === "known" ? "Input 1,500" : "Input 1,950")
        );
        check(
          `${variant} ${width}/${theme} controls before steps before usage before heal`,
          await page.evaluate(() => {
            const sections = [...document.querySelectorAll("main section")];
            const index = (selector) => sections.indexOf(document.querySelector(selector));
            return (
              index('[aria-label="Playback controls"]') <
                index('[aria-labelledby="steps-title"]') &&
              index('[aria-labelledby="steps-title"]') < index('[aria-labelledby="usage-title"]') &&
              index('[aria-labelledby="usage-title"]') < index('[aria-labelledby="heals-title"]')
            );
          })
        );
        const shotUrl = await evidence.getByRole("img").first().getAttribute("src");
        const shot = await page.request.get(new URL(shotUrl, origin).href);
        check(
          `${variant} ${width}/${theme} shot sandbox CSP`,
          shot.status() === 200 &&
            shot.headers()["content-security-policy"] ===
              "sandbox; default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        );
        await capture(`heal-${variant}-${width}-${theme}`, theme);
        await page.getByRole("tab", { name: "Runtime", exact: true }).click();
        check(
          `main identity ${variant} ${width}/${theme}`,
          (await page.getByRole("tabpanel").innerText()).includes("claude-code") &&
            (await page.getByRole("tabpanel").innerText()).includes("Subscription login")
        );
      }
    }
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 1000 });
      await visit("demo-passed");
      check(
        `empty ${width}/${theme} no playback controls`,
        (await page.getByRole("region", { name: "Playback controls" }).count()) === 0
      );
      for (const name of ["Play", "Back 5s", "Forward 5s", "More"])
        check(
          `empty ${width}/${theme} no ${name}`,
          (await page.getByRole("button", { name, exact: true }).count()) === 0
        );
      check(
        `empty ${width}/${theme} no zero timeline`,
        !(await page.locator("main").innerText()).includes("00:00 of 00:00")
      );
      const emptyUsage = await page.getByRole("region", { name: "Usage", exact: true }).innerText();
      check(
        `empty ${width}/${theme} only not recorded`,
        emptyUsage.trim() === "Usage\nNot recorded"
      );
      await capture(`empty-${width}-${theme}`, theme);
    }
  await visit("legacy");
  const evidence = page.getByRole("region", { name: "Self-heal", exact: true });
  // Scroll stable figures, since a failed lazy image is replaced by its fallback.
  for (const figure of await evidence.locator("figure").all()) {
    await figure.scrollIntoViewIfNeeded();
    try {
      await figure.getByText("Screenshot unavailable.", { exact: true }).waitFor();
    } catch (error) {
      await page.screenshot({ path: path.join(out, "legacy-debug.png"), fullPage: true });
      console.error(await evidence.innerHTML());
      throw error;
    }
  }
  check(
    "legacy usage source not guessed",
    (await page.getByRole("region", { name: "Usage", exact: true }).innerText()).includes(
      "Recorded usage (source not recorded)"
    )
  );
  check(
    "legacy no empty main group",
    !(await page.getByRole("region", { name: "Usage", exact: true }).innerText()).includes(
      "Main flow"
    )
  );
  check(
    "legacy identity not guessed",
    (await evidence.innerText()).match(/Not recorded/g)?.length === 3
  );
  check(
    "missing and malformed screenshots isolated",
    (await page.getByText("Screenshot unavailable.", { exact: true }).count()) === 2
  );
  await capture("legacy-390-dark", "dark");
  for (const id of ["demo-single", "demo-multi"]) {
    await visit(id);
    await page.getByText("Recording ready", { exact: true }).first().waitFor();
    check(
      `${id} replay ready`,
      await page.getByRole("button", { name: "Play", exact: true }).isEnabled()
    );
  }
  const offline = await browser.newContext({ offline: true });
  const exported = await offline.newPage();
  exported.on("pageerror", (e) => errors.push(e.message));
  exported.on("request", (r) => {
    if (/^https?:/.test(r.url())) external.push(r.url());
  });
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"])
      for (const variant of ["known", "unknown"]) {
        await exported.setViewportSize({ width, height: 1000 });
        await exported.emulateMedia({ colorScheme: theme });
        await exported.goto(
          pathToFileURL(path.join(root, `runs/demo-heal-${variant}/report.html`)).href
        );
        const name = `offline-${variant}-${width}-${theme}`;
        check(
          `${name} identity`,
          (await exported.locator("#heals").innerText()).includes("Heal runtime: pi")
        );
        check(`${name} images`, (await exported.locator("#heals img").count()) === 2);
        await exported.waitForFunction(() =>
          [...document.querySelectorAll("#heals img")].every(
            (img) => img.complete && img.naturalWidth > 0
          )
        );
        check(
          `${name} cost`,
          (await exported.locator("#metrics").innerText()).includes(
            variant === "known" ? "$0.006508" : "Cost unknown (known subtotal $0.002000)"
          )
        );
        const metrics = await exported.locator("#metrics").innerText();
        check(
          `${name} split usage`,
          metrics.includes("Main flow Subscription") &&
            metrics.includes("800 in, 100 out") &&
            metrics.includes("Self-heal API") &&
            metrics.includes(variant === "known" ? "1500 in, 180 out" : "1950 in, 240 out")
        );
        check(
          `${name} no overflow`,
          await exported.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
        );
        await exported.screenshot({ path: path.join(out, `${name}.png`), fullPage: true });
        result.captures.push(`${name}.png`);
      }
  for (const width of [1440, 390]) {
    await exported.setViewportSize({ width, height: 1000 });
    for (const id of ["demo-passed", "legacy"]) {
      await exported.goto(pathToFileURL(path.join(root, `runs/${id}/report.html`)).href);
      const metrics = await exported.locator("#metrics").innerText();
      check(`offline ${id} ${width} no empty main group`, !metrics.includes("Main flow"));
      check(
        `offline ${id} ${width} source label only for recorded usage`,
        metrics.includes("Recorded usage (source not recorded)") === (id === "legacy")
      );
      if (id === "demo-passed")
        check(`offline empty ${width} not recorded`, metrics.includes("Usage\nNot recorded"));
    }
  }
  check("no page errors", errors.length === 0);
  check("no external requests", external.length === 0);
  await writeFile(path.join(out, "verification.json"), JSON.stringify(result, null, 2));
  console.log(`Verified ${result.checks.length} checks and ${result.captures.length} captures.`);
} finally {
  await browser?.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  await rm(parent, { recursive: true, force: true });
}
