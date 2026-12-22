import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import { afterEach, expect, it } from "vitest";
import type { ReplayIndex, RunEvent, StageClock } from "@corvo/qa-engine/protocol";
import { ownClockReason } from "@corvo/qa-replay";
import { reportFixture } from "./testing/fixture";
import { generateReport } from "./generate";
import { loadReport } from "./load";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(checkpoints = 1, resourcePadding = 0) {
  const qaRoot = await mkdtemp(join(tmpdir(), "qa-report-"));
  roots.push(qaRoot);
  const root = join(qaRoot, "runs", "one");
  await mkdir(root, { recursive: true });
  await reportFixture(root, checkpoints, resourcePadding);
  return root;
}

/** Logs `clock` as what the run knows about the stage's clock, and `extra` after it. */
async function logClock(directory: string, clock: StageClock, ...extra: object[]) {
  const path = join(directory, "events.ndjson");
  const [first, ...rest] = (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as RunEvent)
    .filter((event) => event.kind !== "stage_clock");
  const said = { t: first!.t, by: "conductor", kind: "stage_clock", clock };
  const events = [first!, said, ...extra, ...rest].map((event, i) => ({ ...event, seq: i + 1 }));
  await writeFile(path, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
}
/** The first event reached the stage 350 ms late, and every frame's time counts from it. */
async function delayRecording(directory: string) {
  const path = join(directory, "stage/views/web/index.json");
  const index = JSON.parse(await readFile(path, "utf8")) as ReplayIndex;
  index.calibrations[0]!.t += 350;
  await writeFile(path, JSON.stringify(index));
}

it("labels unknown and partially priced reports without hiding zero or small known costs", async () => {
  const root = await fixture();
  const log = join(root, "events.ndjson");
  const original = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true });
    for (const [usage, label] of [
      [{ costUnknown: true }, "Cost unknown"],
      [{ costUnknown: true, costUsd: 0.25 }, "Cost unknown (known subtotal $0.250000)"],
      [{ costUsd: 0 }, "$0.000000"],
      [{ costUsd: 0.000001 }, "$0.000001"],
    ] as const) {
      const events = original.map((event) =>
        event.kind === "usage" ? { ...event, costUsd: undefined, ...usage } : event
      );
      await writeFile(log, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
      await page.goto(
        pathToFileURL(await generateReport(dirname(dirname(root)), basename(root))).href
      );
      expect(await page.locator("#metrics").innerText()).toContain(label);
    }
  } finally {
    await browser.close();
  }
});

it("opens a moved single HTML offline, seeks failure exactly and synchronizes all panels", async () => {
  const small = await fixture(1, 3 * 1024 * 1024);
  const smallHtml = await readFile(
    await generateReport(dirname(dirname(small)), basename(small)),
    "utf8"
  );
  const root = await fixture(40, 3 * 1024 * 1024);
  const report = await generateReport(dirname(dirname(root)), basename(root));
  const html = await readFile(report, "utf8");
  expect(html).not.toMatch(/NEVER_EMBED_/);
  // Adding 39 checkpoints adds event/index bytes, never another copy of the 3 MiB image.
  expect(Buffer.byteLength(html) - Buffer.byteLength(smallHtml)).toBeLessThan(300_000);
  expect(Buffer.byteLength(html)).toBeLessThan(6 * 1024 * 1024);
  const payload = JSON.parse(
    html.match(/<script id="report-data" type="application\/json">(.*?)<\/script>/s)![1]
  );
  expect(
    Object.values(payload.resources).filter(
      (asset: unknown) => (asset as { mime: string }).mime === "font/woff2"
    )
  ).toHaveLength(1);
  expect(html).toContain("connect-src 'none'");
  expect(html).toContain("script-src 'unsafe-inline';");
  expect(html).toContain(
    "style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:;"
  );
  const moved = await mkdtemp(join(tmpdir(), "qa-report-moved-"));
  roots.push(moved);
  await rename(report, join(moved, "report.html"));
  await rm(root, { recursive: true });
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1200 },
      offline: true,
      serviceWorkers: "block",
    });
    const requests: string[] = [],
      errors: string[] = [];
    context.on("request", (request) => {
      if (/^https?:/.test(request.url())) requests.push(request.url());
    });
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pathToFileURL(join(moved, "report.html")).href);
    expect(await page.locator(".brand").innerText()).toBe("open-qa Run report");
    expect(await page.evaluate(() => document.readyState)).toBe("complete");
    expect(errors).toEqual([]);
    expect(await page.locator("#verdict").textContent()).toBe("Failed");
    expect(await page.locator("#review-status").textContent()).toContain("Reviewer incomplete");
    expect(await page.locator("details.step.failed").getAttribute("open")).not.toBeNull();
    await page.locator("details.step.failed > summary").click({ position: { x: 3, y: 3 } });
    expect(await page.locator("details.step.failed").getAttribute("open")).toBeNull();
    await page.locator("details.step.failed > summary").click({ position: { x: 3, y: 3 } });
    expect(await page.locator("#report").getAttribute("data-time")).toBe("1300");
    expect(await page.locator("#play").textContent()).toBe("Play");
    await page.locator('[data-step="checkout"]').click();
    expect(await page.locator("#report").getAttribute("data-time")).toBe("500");
    await page.locator('[data-step-action="failure"]').click();
    await expect
      .poll(() => page.frameLocator("iframe").locator("#status").textContent())
      .toBe("Checkout unavailable — please try again");
    expect(await page.locator("#report").getAttribute("data-time")).toBe("1300");
    expect(await page.locator("#play").textContent()).toBe("Play");
    expect(
      await page
        .frameLocator("iframe")
        .locator("#status")
        .evaluate((element) => getComputedStyle(element).backgroundImage)
    ).toMatch(/^url\("blob:/);
    await expect
      .poll(() =>
        page
          .frameLocator("iframe")
          .locator("img")
          .evaluate((el) => getComputedStyle(el).display)
      )
      .toBe("none");
    expect(
      await page
        .frameLocator("iframe")
        .locator("#status")
        .evaluate((el) => getComputedStyle(el).gridTemplateColumns)
    ).toMatch(/^56px /);
    expect(await page.locator("#network").innerText()).toContain("POST 500");
    expect(await page.locator("#console").innerText()).toContain("Checkout unavailable");
    expect(await page.locator("#agent").innerText()).toContain("web_click");
    expect(
      await page
        .locator(".event-panel")
        .evaluateAll((panels) => panels.map((panel) => panel.getAttribute("data-time")))
    ).toEqual(["1300", "1300", "1300"]);
    await expect
      .poll(() =>
        page
          .frameLocator("iframe")
          .locator("h1")
          .evaluate((element) => getComputedStyle(element).color)
      )
      .toBe("rgb(45, 65, 140)");
    expect(
      await page
        .frameLocator("iframe")
        .locator("img")
        .evaluate((image) => (image as HTMLImageElement).naturalWidth)
    ).toBe(32);
    await expect
      .poll(() =>
        page
          .frameLocator("iframe")
          .locator("h1")
          .evaluate((element) => {
            const fonts = [...element.ownerDocument.fonts];
            return fonts.map((font) => ({ family: font.family, status: font.status }));
          })
      )
      .toEqual(
        expect.arrayContaining([
          { family: "ReportFixture", status: "loaded" },
          { family: "DynamicFixture", status: "loaded" },
        ])
      );
    if (process.env.QA_REPORT_SCREENSHOT)
      await page.screenshot({ path: process.env.QA_REPORT_SCREENSHOT, fullPage: true });
    await page.locator("#scrubber").fill("800");
    await expect
      .poll(() => page.frameLocator("iframe").locator("#status").textContent())
      .toBe("Ready to place order");
    expect(await page.locator("#network").innerText()).not.toContain("POST 500");
    expect(await page.locator("#console").innerText()).not.toContain("Checkout unavailable");
    await page.locator("#scrubber").fill("390800");
    await expect
      .poll(() => page.frameLocator("iframe").locator("#status").textContent())
      .toBe("Ready to place order");
    await page.locator("#play").click();
    await expect.poll(() => page.locator("#report").getAttribute("data-time")).toBe("391500");
    expect(await page.frameLocator("iframe").locator("#status").textContent()).toBe(
      "Later page state"
    );
    expect(errors).toEqual([]);
    await page.locator('[data-step="checkout"]').click();
    expect(await page.locator("#report").getAttribute("data-time")).toBe("500");
    await page.locator('[data-step-action="failure"]').click();
    await expect
      .poll(() => page.frameLocator("iframe").locator("#status").textContent())
      .toBe("Checkout unavailable — please try again");
    expect(await page.evaluate(() => "pwned" in window)).toBe(false);
    expect(requests).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 20000);

it("explains late recording and skips using the shared run clock", async () => {
  const root = await fixture();
  const report = await generateReport(dirname(dirname(root)), basename(root));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(report).href);
    // Preserve the default failed-step seek, including backwards seeks before recording.
    expect(await page.locator("#report").getAttribute("data-time")).toBe("1300");
    await page.locator("#scrubber").fill("0");
    expect(await page.locator("#recording-start").innerText()).toContain(
      "Recording starts at 0.41s"
    );
    const notice = page.locator("#recording-start");
    expect(await notice.getAttribute("role")).toBe("status");
    const noticeHeight = await notice.evaluate((el) => el.getBoundingClientRect().height);
    expect(noticeHeight).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Skip to recording" }).click();
    expect(await page.locator("#report").getAttribute("data-time")).toBe("410");
    expect(await page.locator("#scrubber").getAttribute("min")).toBe("0");
    await expect
      .poll(() => page.frameLocator("iframe").locator("h1").textContent())
      .toContain("Synthetic workshop");
    expect(await page.locator("#recording-start").isHidden()).toBe(true);
    expect(await notice.evaluate((el) => el.getBoundingClientRect().height)).toBe(noticeHeight);
    await page.locator("#scrubber").fill("0");
    await page.locator("#play").click();
    await expect.poll(() => page.locator("#recording-start").isHidden()).toBe(true);
    await expect
      .poll(() => page.frameLocator("iframe").locator("h1").textContent())
      .toContain("Synthetic workshop");
  } finally {
    await browser.close();
  }
});

it("shows the recording start immediately when a passed run opens", async () => {
  const root = await fixture();
  const path = join(root, "events.ndjson");
  const events = (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const event of events) {
    if (event.kind === "step_finished") event.status = "passed";
    if (event.kind === "run_finished") event.verdict = "passed";
  }
  await writeFile(path, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  const report = await generateReport(dirname(dirname(root)), basename(root));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      offline: true,
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
    });
    await page.goto(pathToFileURL(report).href);
    expect(await page.locator("#report").getAttribute("data-time")).toBe("0");
    expect(await page.locator("#recording-start").innerText()).toContain(
      "Recording starts at 0.41s"
    );
    await page.getByRole("button", { name: "Skip to recording" }).click();
    expect(await page.locator("#report").getAttribute("data-time")).toBe("410");
    expect(
      await page.locator(".event-panel").evaluateAll((panels) => panels.map((p) => p.dataset.time))
    ).toEqual(["410", "410", "410"]);
    await expect
      .poll(() => page.frameLocator("iframe").locator("h1").textContent())
      .toContain("Synthetic workshop");
  } finally {
    await browser.close();
  }
});

it("places recordings with the offset the run measured, and older runs as before", async () => {
  const directory = await fixture();
  const load = () => loadReport(dirname(dirname(directory)), basename(directory));
  // Both logs' record_started suggest 300 ms: the clocks' distance plus how long the reply took.
  const old = (await load()).replay;
  expect(old.views.map((view) => view.offset)).toEqual([300]);
  expect(old.clock).toEqual({ basis: "run", offset: null });
  const path = join(directory, "events.ndjson");
  const original = await readFile(path, "utf8");
  const loadMeasured = async (clock: StageClock) => {
    await logClock(directory, clock);
    const { replay } = await load();
    return { ...replay, offsets: replay.views.map((view) => view.offset) };
  };
  const measured = { offsets: [240], warnings: [], duration: old.duration };
  expect(await loadMeasured({ offset: 240, error: 2 })).toMatchObject(measured);
  // A run that measured, or tried to, does not need the stage's own log.
  await writeFile(join(directory, "stage/events.ndjson"), "corrupt");
  expect(await loadMeasured({ offset: 240, error: 2 })).toMatchObject(measured);
  // The last frame counts from the first, not from when it arrived, which was at 1050.
  await delayRecording(directory);
  expect((await loadMeasured({ offset: 240, error: 2 })).duration).toBe(
    Math.max(old.duration!, 240 + 1400)
  );
  expect((await loadMeasured({ offset: 90_000, error: 2 })).duration).toBe(90_000 + 1400);
  for (const [unavailable, cause] of [
    ["imprecise", "The recordings could not be aligned with this run."],
    ["unanswered", "The recordings could not be aligned with this run."],
    ["measuring", "Still aligning the recordings with this run."],
  ] as const) {
    const { offsets, warnings, clock, duration } = await loadMeasured({ unavailable });
    expect({ offsets, duration }).toEqual({ offsets: [0], duration: 1400 });
    expect(ownClockReason(clock)).toContain(cause);
    expect(warnings).toEqual([ownClockReason(clock)]);
  }
  await writeFile(path, original);
  await expect(load()).rejects.toThrow("Could not read replay events");
});

it("plays a recording it could not align on its own clock, and uses no run time on it", async () => {
  const directory = await fixture();
  // In run time the view opens after the moment shown below; the recording knows nothing of that.
  await logClock(
    directory,
    { unavailable: "imprecise" },
    {
      ...{ t: 700, by: "conductor", kind: "view_opened", actor: "visitor", view: "web" },
      ...{ type: "page", url: "https://example.test/shop" },
    }
  );
  await delayRecording(directory);
  const manifestPath = join(directory, "stage/manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.views[0].segments[0].missing = ["canvas"];
  await writeFile(manifestPath, JSON.stringify(manifest));
  const report = await generateReport(dirname(dirname(directory)), basename(directory));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true });
    await page.goto(pathToFileURL(report).href);
    const time = () => page.locator("#report").getAttribute("data-time");
    const status = () => page.frameLocator("iframe").locator("#status").textContent();
    // Not at the failure's run time, which is another moment in the recording.
    expect(await time()).toBe("0");
    const reason = "The recordings could not be aligned with this run.";
    for (const id of ["#warnings", "#caption"])
      expect(await page.locator(id).innerText()).toContain(reason);
    expect(await page.locator("#warnings").innerText()).toContain("web: canvas");
    // The recording plays and seeks on its own clock, from its first page at 460 to its own end.
    expect(await page.locator("#scrubber").getAttribute("max")).toBe("1400");
    await page.locator("#scrubber").fill("600");
    await expect.poll(status).toBe("Ready to place order");
    await page.locator("#scrubber").fill("1350");
    await expect.poll(status).toBe("Checkout unavailable — please try again");
    await page.locator("#scrubber").fill("600");
    await expect.poll(status).toBe("Ready to place order");
    // Everything that jumps to a run time is off, even for a click that gets through.
    const jumps = page.locator(
      "#go-failure, [data-step], [data-step-action], .event, #reviewer button"
    );
    expect(await jumps.count()).toBeGreaterThan(10);
    await jumps.evaluateAll((buttons) =>
      (buttons as HTMLButtonElement[]).forEach((button) => {
        if (!button.disabled) throw new Error(`Enabled: ${button.textContent}`);
        button.disabled = false;
        button.click();
      })
    );
    expect(await time()).toBe("600");
    expect(await status()).toBe("Ready to place order");
    // Steps and events are listed in full, none of them as the current one.
    expect(await page.locator("[data-step]").count()).toBeGreaterThan(0);
    expect(await page.locator(".event[hidden], .future, .current").count()).toBe(0);
    // To its last frame, which arrived at 1050 and is placed at 1400.
    await page.locator("#play").click();
    await expect.poll(time).toBe("1400");
    await expect.poll(status).toBe("Later page state");
  } finally {
    await browser.close();
  }
}, 20000);

it("isolates symlink artifacts and corrupt replay blocks without changing the result", async () => {
  const root = await fixture();
  const path = join(root, "stage/views/web/000001.ndjson.gz");
  await writeFile(path, "corrupt");
  const corrupt = await loadReport(dirname(dirname(root)), basename(root));
  expect(corrupt.replay.views).toEqual([]);
  expect(corrupt.replay.warnings).toContain("web: Recording unavailable.");
  expect(corrupt.result?.verdict).not.toBe("passed");
  await rm(path);
  await symlink(join(root, "stage/private-config.json"), path);
  const linked = await loadReport(dirname(dirname(root)), basename(root));
  expect(linked.replay.views).toEqual([]);
  expect(linked.replay.warnings).toContain("web: Recording unavailable.");
  expect(JSON.stringify(linked)).not.toContain("PRIVATE_CONFIG_SENTINEL");
});

it("renders an incomplete run without fabricating replay or a verdict", async () => {
  const root = await fixture();
  await rm(join(root, "stage"), { recursive: true });
  await writeFile(join(root, "events.ndjson"), "");
  const path = await generateReport(dirname(dirname(root)), basename(root));
  const html = await readFile(path, "utf8");
  expect(html).toContain('"verdict":"incomplete"');
  expect(html).toContain("No replay was recorded");
});

it("validates MIME and size even for duplicate asset hashes", async () => {
  const root = await fixture();
  const path = join(root, "stage/assets/index.json");
  const assets = JSON.parse(await readFile(path, "utf8"));
  const original = assets["https://example.test/font.woff2"];
  assets["https://example.test/alias"] = { ...original, mime: "text/html" };
  await writeFile(path, JSON.stringify(assets));
  await expect(loadReport(dirname(dirname(root)), basename(root))).rejects.toThrow(
    "Unsupported replay asset type"
  );
  assets["https://example.test/alias"] = { ...original, bytes: original.bytes + 1 };
  await writeFile(path, JSON.stringify(assets));
  await expect(loadReport(dirname(dirname(root)), basename(root))).rejects.toThrow("integrity");
});

it("reads legacy, unsupported and invalid snapshot states without exporting unknown data", async () => {
  const root = await fixture();
  expect((await loadReport(dirname(dirname(root)), basename(root))).executionSnapshot).toEqual({
    status: "not-recorded",
    label: "Not recorded",
  });
  for (const schemaVersion of [99, 1]) {
    await writeFile(
      join(root, "run.json"),
      JSON.stringify({
        run: {
          metadata: {
            executionSnapshot: { schemaVersion, token: "secret-sentinel-do-not-export" },
          },
        },
      })
    );
    const data = await loadReport(dirname(dirname(root)), basename(root));
    expect(data.executionSnapshot.status).toBe(schemaVersion === 99 ? "unsupported" : "invalid");
    expect(
      await readFile(await generateReport(dirname(dirname(root)), basename(root)), "utf8")
    ).not.toContain("secret-sentinel-do-not-export");
  }
});

it("bundles the pure projection entry for browsers without the server reader", async () => {
  const result = await build({
    stdin: { contents: 'export * from "@corvo/qa-inspect";', resolveDir: process.cwd() },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    metafile: true,
  });
  expect(
    Object.keys(result.metafile!.inputs).some((file) => /qa-inspect\/src\/server\//.test(file))
  ).toBe(false);
});

it("exports only the committed prefix and shares the reader projection", async () => {
  const qaRoot = await mkdtemp(join(tmpdir(), "qa-report-committed-"));
  roots.push(qaRoot);
  const root = join(qaRoot, "runs", "one");
  await reportFixture(root);
  const raw = await readFile(join(root, "events.ndjson"));
  const events = raw
    .toString("utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const last = events.at(-1)!;
  await writeFile(
    join(root, "run.json"),
    JSON.stringify({
      run: { id: "one", flow: "fixture", startedAt: 0 },
      eventIndex: { bytes: raw.length, count: events.length, lastSeq: last.seq, lastT: last.t },
      result: { verdict: "failed", finishedAt: last.t },
    })
  );
  await writeFile(join(root, "events.ndjson"), raw.toString("utf8") + '{"secret":"SECRET_SENTINEL');
  const html = await readFile(await generateReport(dirname(dirname(root)), basename(root)), "utf8");
  expect(html).not.toContain("SECRET_SENTINEL");
  const payload = JSON.parse(
    html.match(/<script id="report-data" type="application\/json">(.*?)<\/script>/s)![1]
  );
  const { FileRunReader } = await import("@corvo/qa-inspect/server");
  expect(payload.data).toEqual((await new FileRunReader(qaRoot).readRun("one")).projection);
  await rm(join(root, "stage"), { recursive: true });
  expect((await loadReport(dirname(dirname(root)), basename(root))).replay.warnings).toContain(
    "No replay was recorded for this run."
  );
});

it("keeps Passed at zero and Inconclusive neutral with its reason in Details", async () => {
  const root = await fixture();
  const rows = (await readFile(join(root, "events.ndjson"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      offline: true,
      viewport: { width: 390, height: 844 },
      colorScheme: "dark",
    });
    for (const verdict of ["passed", "inconclusive"]) {
      Object.assign(rows.at(-1)!, { verdict, reason: "Fixture reason" });
      await writeFile(
        join(root, "events.ndjson"),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n"
      );
      await page.goto(
        pathToFileURL(await generateReport(dirname(dirname(root)), basename(root))).href
      );
      expect(await page.locator("#report").getAttribute("data-time")).toBe("0");
      expect(await page.locator("#play").textContent()).toBe("Play");
      expect(await page.locator("#verdict-icon .status-icon").getAttribute("class")).toContain(
        verdict === "passed" ? "success" : "neutral"
      );
      expect(await page.locator("#run-details").getAttribute("open")).toBeNull();
      expect(await page.locator("#reason").textContent()).toBe("Fixture reason");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
    }
    await writeFile(
      join(root, "events.ndjson"),
      rows
        .filter((row) => !["step_finished", "run_finished"].includes(row.kind))
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n"
    );
    await page.goto(
      pathToFileURL(await generateReport(dirname(dirname(root)), basename(root))).href
    );
    expect(await page.locator("#verdict").textContent()).toBe("Incomplete");
    await page.locator("details.step > summary").click({ position: { x: 3, y: 3 } });
    for (const action of ["end", "failure"]) {
      const target = page.locator(`[data-step-action="${action}"]`);
      expect(await target.isDisabled()).toBe(true);
      expect(await target.textContent()).toContain("Not recorded");
      expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
  } finally {
    await browser.close();
  }
});

it("attributes committed event failures to run data instead of the snapshot", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "run.json"),
    JSON.stringify({
      run: { id: "one", flow: "fixture", startedAt: 0 },
      eventIndex: { bytes: 9999999, count: 1, lastSeq: 1, lastT: 0 },
    })
  );
  await expect(loadReport(dirname(dirname(root)), "one")).rejects.toThrow(
    "Could not read QA run data"
  );
});

it("keeps the legacy unindexed report fallback explicit and rejects malformed legacy events", async () => {
  const root = await fixture();
  const loaded = await loadReport(dirname(dirname(root)), "one");
  expect(loaded.events.length).toBeGreaterThan(0);
  await writeFile(join(root, "events.ndjson"), '{"uncommitted":');
  await expect(loadReport(dirname(dirname(root)), "one")).rejects.toThrow(
    "Could not read QA run events"
  );
});

it("summarizes all review batches offline and names the incomplete rubric item", async () => {
  const root = await fixture();
  const log = join(root, "events.ndjson");
  const events = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const check = {
    actor: "visitor",
    step: "checkout",
    item: "wait",
    status: "unknown",
    reason: "Result unavailable",
    eventSeqs: [],
    shots: [],
  };
  const entries = [
    { status: "incomplete", reason: "Missing waiting evidence", checks: [check], findings: [] },
    {
      status: "completed",
      reason: "Later steps checked",
      checks: [],
      findings: [
        {
          actor: "visitor",
          step: "later",
          category: "other",
          severity: "low",
          description: "Unclear feedback",
          eventSeqs: [],
          shots: ["shots/later.png"],
        },
      ],
    },
  ].map((result) => ({
    kind: "reviewer_result",
    by: "conductor",
    t: 1400,
    originalVerdict: "passed",
    verdict: "inconclusive",
    result,
  }));
  events.splice(events.length - 1, 0, ...entries);
  await writeFile(
    log,
    events.map((event, index) => JSON.stringify({ ...event, seq: index + 1 })).join("\n") + "\n"
  );
  const report = await generateReport(dirname(dirname(root)), basename(root));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.context().setOffline(true);
    await page.goto(pathToFileURL(report).href);
    const summary = await page.locator("#review-status").textContent();
    expect(summary).toContain("Reviewer incomplete");
    expect(summary).toContain("1 completed · 1 incomplete · 0 skipped");
    expect(summary).toContain("unresolved: visitor/checkout: wait");
    expect(await page.locator("#review-checks").textContent()).toContain(
      "Batch 1/2 · incomplete · Missing waiting evidence"
    );
    expect(await page.locator("#review-checks").textContent()).toContain(
      "Batch 2/2 · completed · Later steps checked"
    );
    expect(await page.locator("#review-findings").textContent()).toContain("Unclear feedback");
  } finally {
    await browser.close();
  }
});
