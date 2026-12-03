import { setTimeout } from "node:timers";
import process from "node:process";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { pathToFileURL, URL } from "node:url";
import path from "node:path";
export async function verifyStudio(launcher, project, chromium) {
  const flow = "readonly-workshop";
  await writeFile(
    path.join(project, flow + ".flow.yaml"),
    `key: ${flow}
name: Workshop
story: Reserve a workshop seat
actors: {guest: {views: [page]}}
views: {page: {surface: web}}
steps: [{do: Reserve a place}]
`
  );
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
      const executionStatus = await page.evaluate(async () => {
        const endpoint = "/api" + globalThis.location.pathname.replace(/\/runs$/, "/execution");
        const response = await globalThis.fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "status",
            runId: "run_00000000-0000-4000-8000-000000000001",
          }),
        });
        return response.status;
      });
      assert.equal(executionStatus, 405, "A read-only Studio must reject execution requests");
      await page.getByText("Failed checkout · single view", { exact: false }).first().waitFor();
      assert.deepEqual(errors, []);
      const flowId = createHash("sha256").update(flow).digest("hex");
      await page.goto(page.url().replace(/\/runs$/, "/flows/" + flowId));
      await page.getByRole("button", { name: "Run", exact: true }).click();
      await page
        .getByRole("dialog", { name: "Run flow" })
        .getByText("open-qa studio --allow-run", { exact: true })
        .waitFor();
      assert.equal(await page.getByRole("button", { name: "Review run" }).count(), 0);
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
