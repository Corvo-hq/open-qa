import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { runFixture } from "./run-fixture.mjs";

const app = resolve(import.meta.dirname, "..");
const root = await mkdtemp(join(app, ".next/runs-focus-"));
const runsPath = "/projects/replay/runs";
const runHref = runsPath + "/checkout";
const apiPath = "/api" + runsPath;
const otherHref = runsPath + "/run-19";
let child;
let browser;
try {
  await writeFile(join(root, "config.yaml"), "projectId: replay\ntimeZone: UTC\n");
  const checkout = await runFixture(root);
  const { run } = JSON.parse(await readFile(join(checkout.directory, "run.json"), "utf8"));
  for (let i = 1; i <= 19; i++) {
    const id = `run-${i}`;
    const directory = join(root, "runs", id);
    const startedAt = run.startedAt + i - 6;
    await mkdir(directory);
    await writeFile(
      join(directory, "run.json"),
      JSON.stringify({
        run: { id, flow: i === 19 ? "Sign in" : "Checkout", startedAt },
        eventIndex: { bytes: 0, count: 0, lastSeq: 0, lastT: 0 },
        result: { verdict: "failed", finishedAt: startedAt + 1000 },
      })
    );
  }
  child = spawn(process.execPath, [join(app, "scripts/launch.mjs"), "--root", root, "--no-open"], {
    cwd: app,
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const bootstrap = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Studio startup timed out")), 40000);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/session#[a-f0-9]+/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[0]);
      }
    });
    child.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error("Studio exited before startup"));
    });
  });
  browser = await chromium.launch();
  const context = await browser.newContext();
  const signIn = await context.newPage();
  await signIn.goto(bootstrap);
  await signIn.waitForURL(`**${runsPath}`);
  await signIn.close();

  for (const width of [390, 1440]) {
    const page = await context.newPage();
    try {
      await verifyRuns(page, new URL(runsPath, bootstrap).href, width);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}

async function verifyRuns(page, base, width) {
  await page.setViewportSize({ width, height: 900 });
  page.setDefaultTimeout(10000);
  await page.addInitScript(
    ({ apiPath, runHref }) => {
      const frame = requestAnimationFrame.bind(window);
      const fetchFromPage = window.fetch.bind(window);
      const trial = (window.runsFocusTrial = { armed: false, hold: false, rowBeforeCommit: null });

      // Let a real animation frame run ahead of the React task that commits the cached rows.
      window.fetch = (...args) => {
        if (trial.armed && String(args[0]).startsWith(apiPath + "?")) {
          trial.armed = false;
          trial.hold = true;
          frame(() =>
            frame(() => {
              trial.rowBeforeCommit = Boolean(document.querySelector(`a[href="${runHref}"]`));
              trial.hold = false;
            })
          );
        }
        return fetchFromPage(...args);
      };
      window.MessageChannel = class extends MessageChannel {
        constructor() {
          super();
          const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
          Object.defineProperty(this.port1, "onmessage", {
            set(callback) {
              onmessage.set.call(this, (event) => {
                if (trial.hold) frame(() => frame(() => callback.call(this, event)));
                else callback.call(this, event);
              });
            },
          });
        }
      };
    },
    { apiPath, runHref }
  );

  let heldQuery;
  const refresh = Promise.withResolvers();
  await page.route(
    (url) => url.pathname === apiPath,
    async (route) => {
      if (new URL(route.request().url()).search === heldQuery) await refresh.promise;
      await route.continue();
    }
  );
  const query = width === 390 ? "?q=Checkout&result=failed" : "";
  const list = base + query;
  const runLink = page.locator(`a[href="${runHref}"]:visible`);
  try {
    await page.goto(list);
    await runLink.waitFor();
    await runLink.evaluate((node) => node.scrollIntoView({ block: "center" }));
    await runLink.focus();
    const before = await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => resolve(scrollY)))
    );
    assert.ok(before > 0, "The fixture must require scrolling to reach the run");
    await runLink.click();
    await page.waitForURL(`**${runHref}`);
    const back =
      width === 390
        ? page.getByRole("button", { name: "Back to Runs" })
        : page
            .getByRole("navigation", { name: "Project navigation" })
            .getByRole("link", { name: "Runs", exact: true });
    await back.waitFor();
    heldQuery = query;
    await page.evaluate(() => {
      window.runsFocusTrial.armed = true;
    });
    await back.click();
    await page.waitForURL(list);
    await runLink.waitFor();
    assert.equal(
      await page.evaluate(() => window.runsFocusTrial.rowBeforeCommit),
      false,
      "A frame must run before the cached row commits"
    );
    assert.equal(
      await runLink.evaluate((node) => document.activeElement === node),
      true,
      "Back to Runs should focus the cached run link before the refresh responds"
    );
    assert.equal(await page.evaluate(() => scrollY), before, "Returning should restore scroll");
    assert.ok(
      await runLink.evaluate((node) => {
        const bounds = node.getBoundingClientRect();
        return bounds.top >= 0 && bounds.bottom <= innerHeight;
      }),
      "The focused run should be in the viewport"
    );
  } finally {
    refresh.resolve();
  }

  await page.goto(base + "?q=Check");
  await runLink.click();
  await page.waitForURL(`**${runHref}`);
  await page.goto(base);
  const otherRun = page.locator(`a[href="${otherHref}"]:visible`);
  await otherRun.waitFor();
  const search = page.getByRole("searchbox", { name: "Search runs" });
  const searchRefresh = Promise.withResolvers();
  await page.route(`**${apiPath}?q=Check`, async (route) => {
    await searchRefresh.promise;
    await route.continue();
  });
  try {
    await search.focus();
    await page.keyboard.type("Check");
    await page.waitForURL(base + "?q=Check");
    await otherRun.waitFor({ state: "hidden" });
    await runLink.waitFor();
    await page.keyboard.type("out");
    assert.equal(await search.inputValue(), "Checkout", "No typed letters should be lost");
    assert.ok(await search.evaluate((node) => document.activeElement === node));
    await page.waitForURL(base + "?q=Checkout");
  } finally {
    searchRefresh.resolve();
  }
  console.log(`Runs restored scroll and row focus and kept search focused at ${width}px`);
}
