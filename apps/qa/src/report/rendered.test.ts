import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { afterEach, expect, it } from "vitest";
import type { RenderedContent } from "@corvo/qa-engine/protocol";
import { runTime } from "@corvo/qa-replay";
import { startTestbed } from "../../testbed/server";
import { startTestStage } from "../testbed/stage";
import { generateReport } from "./generate";
import { loadReport } from "./load";

let root: string | undefined;
let site: Awaited<ReturnType<typeof startTestbed>> | undefined;
let stage: Awaited<ReturnType<typeof startTestStage>> | undefined;
afterEach(async () => {
  try {
    await stage?.close();
  } finally {
    await site?.close();
    if (root) await rm(dirname(dirname(root)), { recursive: true, force: true });
  }
});

it("replays rendered updates beside a page in the offline report on the same run clock", async () => {
  const qaRoot = await mkdtemp(join(tmpdir(), "qa-rendered-report-"));
  root = join(qaRoot, "runs", "one");
  await mkdir(root, { recursive: true });
  site = await startTestbed();
  stage = await startTestStage(site.origin);
  for (const template of ["chat", "email"] as const)
    await stage.client.openView({
      actor: "alice",
      view: `alice.${template}`,
      type: "rendered",
      template,
    });
  await stage.client.openView({
    actor: "alice",
    view: "alice.web",
    type: "page",
    url: `${site.origin}/form.html`,
  });
  await stage.client.recordStart({ views: ["alice.chat", "alice.email", "alice.web"] });
  const push = async (view: string, content: RenderedContent) => {
    expect(await stage!.client.renderView({ view, content })).toEqual({ view, rendered: true });
  };
  await push("alice.chat", {
    template: "chat",
    title: "Alerts",
    messages: [{ id: "one", author: "Sample app", time: "12:00", content: "Investigating" }],
  });
  await stage.call("view_snapshot", { view: "alice.chat" });
  await push("alice.email", {
    template: "email",
    from: "Sample app",
    subject: "Incident resolved",
    html: "<h2>Recovered</h2><p>All checks passed.</p>",
  });
  await push("alice.chat", {
    template: "chat",
    title: "Alerts",
    messages: [
      {
        id: "one",
        author: "Sample app",
        time: "12:01",
        content: "Resolved",
        embeds: [{ title: "Healthy" }],
        buttons: [{ label: "Open incident" }],
      },
    ],
  });
  expect(
    JSON.stringify((await stage.call("view_snapshot", { view: "alice.chat" })).result)
  ).toContain("Healthy");
  await stage.client.recordStop({ views: "all" });
  await stage.client.flushArtifacts({
    destination: { type: "directory", path: join(root, "stage") },
  });
  // Model the conductor's independently started monotonic clock.
  const events = (await stage.events()).map((event) => ({ ...event, t: event.t + 500 }));
  await writeFile(
    join(root, "events.ndjson"),
    events.map((event) => JSON.stringify(event)).join("\n") + "\n"
  );
  await stage.close();
  stage = undefined;
  const loaded = await loadReport(qaRoot, "one");
  expect(loaded.replay.warnings).toEqual([]);
  expect(loaded.replay.views.map((view) => view.index.view).sort()).toEqual([
    "alice.chat",
    "alice.email",
    "alice.web",
  ]);
  expect(loaded.replay.views.every((view) => view.offset === 500)).toBe(true);
  const chat = loaded.replay.views.find((view) => view.index.view === "alice.chat")!;
  const firstUpdate = Object.values(chat.blocks)
    .flat()
    .find(
      (row) => row.event.type === 3 && JSON.stringify(row.event.data).includes("Investigating")
    )!;
  const earlier = Math.ceil(runTime(chat, firstUpdate)) + 1;
  const end = Math.ceil(events.at(-1)!.t);
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    const requests: string[] = [];
    context.on("request", (request) => {
      if (/^https?:/.test(request.url())) requests.push(request.url());
    });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    await page.goto(pathToFileURL(await generateReport(qaRoot, "one")).href);
    const seek = async (t: number) => {
      await page.locator("#scrubber").fill(String(t));
      expect(await page.locator("#report").getAttribute("data-time")).toBe(String(t));
    };
    await seek(end);
    expect(await page.locator(".view-cell iframe").count()).toBe(3);
    const frame = (view = "alice.chat") =>
      page.locator(`.view-cell[data-view="${view}"]`).frameLocator("iframe");
    await expect.poll(() => frame().getByRole("heading", { name: "Healthy" }).count()).toBe(1);
    await seek(earlier);
    await expect.poll(() => frame().getByText("Investigating", { exact: true }).count()).toBe(1);
    expect(await frame().getByRole("heading", { name: "Healthy" }).count()).toBe(0);
    await seek(end);
    await page.locator("#view").selectOption("alice.email");
    await expect
      .poll(() => frame("alice.email").getByRole("heading", { name: "Recovered" }).count())
      .toBe(1);
    expect(await page.locator("#report").getAttribute("data-time")).toBe(String(end));
    await page.locator("#view").selectOption("alice.web");
    await expect
      .poll(() => frame("alice.web").getByRole("button", { name: "Sign in" }).count())
      .toBe(1);
    expect(await page.locator("#report").getAttribute("data-time")).toBe(String(end));
    expect(requests).toEqual([]);
  } finally {
    await browser.close();
  }
}, 20000);
