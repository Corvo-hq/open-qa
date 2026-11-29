import { setTimeout } from "node:timers";
import process from "node:process";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pathToFileURL, URL } from "node:url";
import path from "node:path";
export async function verifyStudio(launcher, project, chromium) {
  const child = spawn(process.execPath, [launcher, "--root", project, "--no-open"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  try {
    const deadline = Date.now() + 45000;
    while (!output.includes("/session#")) {
      assert(child.exitCode === null && Date.now() < deadline, `Studio failed: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const url = output.match(/http:\/\/127\.0\.0\.1:\d+\/session#[a-f0-9]+/)[0];
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(url);
      await page.waitForURL("**/runs");
      await page.getByText("Failed checkout · single view", { exact: false }).first().waitFor();
      assert.deepEqual(errors, []);
      await page.goto(new URL("/runs/demo-single", url).href);
      await page.getByText("Steps", { exact: true }).first().waitFor();
      assert.deepEqual(errors, []);
      await page.goto(pathToFileURL(path.join(project, "runs/demo-single/report.html")).href);
      await page.locator(".view-cell iframe").first().waitFor();
      await page.locator(".view-cell").first().frameLocator("iframe").locator("h1").waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
  }
}
