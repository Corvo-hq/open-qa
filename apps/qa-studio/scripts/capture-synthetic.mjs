import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const [rootArg, outputArg] = process.argv.slice(2);
if (!rootArg || !outputArg)
  throw new Error("Provide the synthetic local-web root and a new evidence directory");
const root = resolve(rootArg);
const output = resolve(outputArg);
const config = await readFile(join(root, "config.yaml"), "utf8");
assert.match(config, /^projectId: synthetic-local-web$/m);
await mkdir(output);
const child = spawn(
  process.execPath,
  [fileURLToPath(new URL("./launch.mjs", import.meta.url)), "--root", root, "--no-open"],
  {
    stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: process.env.PATH, LANG: "en_US.UTF-8", TZ: "UTC" },
  }
);
let browser;
try {
  const bootstrap = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Synthetic Studio launch timed out")), 35000);
    let text = "";
    child.stdout.on("data", (chunk) => {
      text += chunk;
      const match = text.match(/http:\/\/127\.0\.0\.1:\d+\/session#[a-f0-9]+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Synthetic Studio launch failed"));
    });
  });
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    colorScheme: "light",
    serviceWorkers: "block",
    recordVideo: { dir: output, size: { width: 1440, height: 1000 } },
  });
  const external = [];
  const origin = new URL(bootstrap).origin;
  await context.addCookies([{ name: "cv-theme", value: "light", url: origin }]);
  await context.route(/^https?:/, async (route) => {
    if (new URL(route.request().url()).origin === origin) await route.continue();
    else {
      external.push("external-request");
      await route.abort();
    }
  });
  const page = await context.newPage();
  await page.goto(bootstrap);
  await page.getByRole("link", { name: "Runs", exact: true }).first().click();
  await page.getByText("local-web.yaml", { exact: true }).first().waitFor();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  await page.screenshot({ path: join(output, "studio-runs.png") });
  const runs = await Promise.all(
    (await readdir(join(root, "runs"))).map(async (id) => ({
      id,
      flow: JSON.parse(await readFile(join(root, "runs", id, "run.json"), "utf8")).run.flow,
    }))
  );
  const matches = runs.filter((run) => run.flow === "local-web.yaml");
  assert.equal(matches.length, 1, "Expected one synthetic YAML flow run");
  const id = matches[0].id;
  await page.goto(`${origin}/projects/synthetic-local-web/runs/${id}`);
  const iframe = page.locator('iframe[title="page recording"]');
  await iframe.waitFor();
  const slider = page.getByLabel("Playback position", { exact: true });
  await slider.press("End");
  await page
    .frameLocator('iframe[title="page recording"]')
    .getByText("Reservation confirmed", { exact: true })
    .waitFor();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  await page.getByRole("region", { name: "Run result", exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "studio-replay.png") });
  const video = page.video();
  await context.close();
  await rename(await video.path(), join(output, "studio-replay.webm"));
  const offline = await browser.newContext({
    offline: true,
    serviceWorkers: "block",
    viewport: { width: 1440, height: 1000 },
  });
  offline.on("request", (request) => {
    if (/^https?:/.test(request.url())) external.push("external-request");
  });
  const report = await offline.newPage();
  await report.goto(pathToFileURL(join(root, "runs", id, "report.html")).href);
  const max = await report.locator("#scrubber").getAttribute("max");
  assert.ok(max !== null && max !== "", "Expected an offline replay endpoint");
  await report.locator("#scrubber").fill(max);
  await report.frameLocator(".view-cell iframe").getByRole("status").waitFor();
  await report.screenshot({ path: join(output, "offline-report.png") });
  assert.deepEqual(external, []);
  const files = {};
  for (const name of (await readdir(output)).sort())
    files[name] = createHash("sha256")
      .update(await readFile(join(output, name)))
      .digest("hex");
  await writeFile(
    join(output, "source.json"),
    JSON.stringify(
      {
        source: "apps/qa/examples/local-web",
        generator: "apps/qa-studio/scripts/capture-synthetic.mjs",
        node: process.version,
        chromium: browser.version(),
        synthetic: true,
        externalRequests: external.length,
        files,
      },
      null,
      2
    ) + "\n"
  );
  process.stdout.write(
    "Captured synthetic Studio replay, video and offline report; zero external requests.\n"
  );
} finally {
  await browser?.close();
  child.kill("SIGTERM");
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
}
