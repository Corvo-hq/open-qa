import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { runFixture } from "./run-fixture.mjs";

const app = resolve(import.meta.dirname, "..");
const root = await mkdtemp(join(app, ".next/runs-focus-"));
const query = "?q=Checkout&result=failed";
const runsPath = "/projects/replay/runs";
const runHref = runsPath + "/checkout";
const apiPath = "/api" + runsPath;
let child;
let browser;
const refresh = Promise.withResolvers();
try {
  await writeFile(join(root, "config.yaml"), "projectId: replay\ntimeZone: UTC\n");
  await runFixture(root);
  child = spawn(process.execPath, [join(app, "scripts/launch.mjs"), "--root", root, "--no-open"], {
    cwd: app,
    env: { PATH: process.env.PATH },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const bootstrap = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Studio startup timed out")), 15000);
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
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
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

  let returning = false;
  await page.route(`**${apiPath}?**`, async (route) => {
    if (returning) await refresh.promise;
    await route.continue();
  });
  const list = new URL(runsPath + query, bootstrap).href;
  await page.goto(bootstrap);
  await page.waitForURL(`**${runsPath}`);
  await page.goto(list);
  const runLink = page.locator(`a[href="${runHref}"]:visible`);
  await runLink.focus();
  await runLink.click();
  const back = page.getByRole("button", { name: "Back to Runs" });
  await back.waitFor();
  returning = true;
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
  console.log("Back to Runs restored keyboard focus before the list refresh");
} finally {
  refresh.resolve();
  await browser?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}
