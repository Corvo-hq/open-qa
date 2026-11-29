import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { SecretRedactor } from "@corvo/qa-engine";
import { runExample } from "./run";
import { checkFlows } from "../../src/flow-check";
import { scanRunArtifacts } from "../../src/artifact-scan";
import { FileRunStore } from "../../src/adapters/file-run-store";

it("runs both public local-web flows with real recording and replays offline without private input values", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synthetic-local-web-"));
  const root = join(directory, "project");
  try {
    const results = await runExample(root);
    expect(results).toHaveLength(2);
    expect(await checkFlows(root, { root, lint: false })).toMatchObject({ failed: false });
    const store = new FileRunStore(root);
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
      const network: string[] = [];
      context.on("request", (request) => {
        if (/^https?:/.test(request.url())) network.push(request.url());
      });
      const page = await context.newPage();
      for (const result of results) {
        const events = await store.readEvents(result.id);
        expect(events.some((event) => event.kind === "record_started")).toBe(true);
        expect(events.some((event) => event.kind === "action" && event.by === "agent")).toBe(true);
        const redactor = new SecretRedactor();
        redactor.add(["synthetic-password-only"]);
        const scan = await scanRunArtifacts(root, result.id, redactor);
        expect(scan.status).toBe("passed");
        expect(await readFile(result.report, "utf8")).not.toContain("synthetic-password-only");
        await page.goto(pathToFileURL(result.report).href);
        const end = await page.locator("#scrubber").getAttribute("max");
        await page.locator("#scrubber").fill(end!);
        await expect
          .poll(() => page.frameLocator(".view-cell iframe").getByRole("status").textContent())
          .toBe("Reservation confirmed");
      }
      expect(network).toEqual([]);
    } finally {
      await browser.close();
    }
    await expect(runExample(root)).rejects.toMatchObject({ code: "EEXIST" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60000);
