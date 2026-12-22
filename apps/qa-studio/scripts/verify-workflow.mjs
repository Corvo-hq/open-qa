import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { CLOCK_CASES, clockCaseFixture, OFFSET, settleClock } from "./clock-cases.mjs";
import { commitEvent, multiViewFixture, showRecordings } from "./multi-view-fixture.mjs";
import { runFixture } from "./run-fixture.mjs";

const output = resolve(process.argv[2]),
  root = await mkdtemp(join(tmpdir(), "studio-workflow-"));
await mkdir(output, { recursive: true });
const target = createServer((_req, res) => res.end("<h1>Workshop</h1>"));
await new Promise((ready) => target.listen(0, "127.0.0.1", ready));
const bin = join(root, "bin"),
  home = join(root, "home");
await mkdir(bin);
await mkdir(home);
await writeFile(join(bin, "claude"), "#!/bin/sh\nexec /bin/sleep 60\n", { mode: 0o700 });
await writeFile(
  join(root, "config.yaml"),
  `projectId: workshop\ntargets:\n  local: {url: 'http://127.0.0.1:${target.address().port}', allow: [127.0.0.1]}\n  prod: {url: 'https://example.test', allow: [example.test]}\n`
);
await writeFile(
  join(root, "checkout.flow.yaml"),
  "key: checkout\nname: Checkout\nstory: Confirm a workshop reservation\nactors: { guest: {views: [page]} }\nviews: {page: {surface: web}}\nsteps: [{do: Reserve a place}]\n"
);
const longDetails = "https://fixture.invalid/" + encodeURIComponent("工作坊".repeat(20));
await writeFile(
  join(root, "reservation.flow.yaml"),
  "key: Checkout confirmation\nname: Reservation confirmation\nstory: Confirm that a workshop seat was reserved\nactors: {visitor: {views: [web]}}\nviews: {web: {surface: web}}\nsteps: [{id: checkout, do: Reserve a workshop seat at " +
    longDetails +
    "}, {id: inspect, do: Inspect the confirmation}]\n"
);
const { directory } = await runFixture(root, "example");
const metadataFile = join(directory, "run.json");
const metadata = JSON.parse(await readFile(metadataFile, "utf8"));
metadata.findings = [
  {
    actor: "visitor",
    step: "checkout",
    category: "other",
    severity: "medium",
    description: "Missing confirmation",
    eventSeqs: [],
    shots: ["shots/confirmation.png"],
    reproductionSteps: ["Use {{secrets.fixture}} to read the confirmation"],
  },
];
await writeFile(metadataFile, JSON.stringify(metadata));
await runFixture(root, "typed", "web", { typing: true });
await multiViewFixture(root, "multi", { pageScroll: true });
await multiViewFixture(root, "unaligned", {
  clock: { unavailable: "imprecise" },
  late: 350,
  missing: ["canvas"],
});
for (const given of CLOCK_CASES) await clockCaseFixture(root, given);
// One is measured while its player is paused, the other while it plays.
const liveRuns = {
  paused: "run_00000000-0000-4000-8000-000000000001",
  playing: "run_00000000-0000-4000-8000-000000000002",
};
const liveDirectories = {};
for (const [name, id] of Object.entries(liveRuns)) {
  const measuring = { live: true, clock: { unavailable: "measuring" } };
  liveDirectories[name] = (await multiViewFixture(root, id, measuring)).directory;
}
// These have only a log at first, so their player changes clocks twice.
const loggedRuns = {
  paused: "run_00000000-0000-4000-8000-000000000003",
  playing: "run_00000000-0000-4000-8000-000000000004",
};
for (const id of Object.values(loggedRuns)) {
  const given = { id, state: "log", closed: false };
  liveDirectories[id] = (await clockCaseFixture(root, given, { live: true })).directory;
}
const child = spawn(
  process.execPath,
  [
    fileURLToPath(new URL("../../qa/src/cli.ts", import.meta.url)),
    "studio",
    "--root",
    root,
    "--allow-run",
    "--no-open",
  ],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: home,
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
      PLAYWRIGHT_BROWSERS_PATH: resolve(chromium.executablePath(), "../../.."),
      LANG: "en_US.UTF-8",
      TZ: "UTC",
    },
  }
);
async function checkScreenCursor(page) {
  await page
    .waitForFunction(
      // The main view keeps a 24 to 28 px cursor at any zoom; thumbnails draw a smaller one.
      () =>
        [...document.querySelectorAll(".open-qa-cursor:not([hidden]) svg")].some((svg) => {
          const width = svg.getBoundingClientRect().width;
          return width >= 24 - 0.1 && width <= 28 + 0.1;
        }),
      undefined,
      { timeout: 3000 }
    )
    .catch(async (error) => {
      const cursors = await page.evaluate(() =>
        [...document.querySelectorAll(".open-qa-cursor")].map((node) => ({
          hidden: node.hidden,
          width: node.querySelector("svg")?.getBoundingClientRect().width,
        }))
      );
      throw new Error("Screen cursor check failed: " + JSON.stringify(cursors), { cause: error });
    });
}
let browser;
try {
  const url = await new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error("Studio startup timed out")), 40000);
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const match = buf.match(/http:\/\/127\.0\.0\.1:\d+\/session#[a-f0-9]+/);
      if (match) {
        clearTimeout(timer);
        res(match[0]);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      rej(new Error("CLI exited before startup"));
    });
  });
  const origin = new URL(url).origin,
    base = origin + "/projects/workshop";
  browser = await chromium.launch();
  const context = await browser.newContext({ serviceWorkers: "block", reducedMotion: "reduce" });
  await context.route(/^https?:/, (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
  );
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForURL(base + "/runs");
  const flowId = createHash("sha256").update("checkout").digest("hex");
  const request = (body) =>
    page.evaluate(async (input) => {
      const r = await fetch("/api/projects/workshop/execution", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      return { status: r.status, data: await r.json() };
    }, body);
  assert.equal((await request({ action: "review", flowId, target: "prod" })).status, 403);
  assert.equal(
    (await request({ action: "review", flowId, target: "local", source: "other.flow.yaml" }))
      .status,
    400
  );
  const stream = await context.request.get(origin + "/api/projects/workshop/runs/example/stream", {
    headers: { "Last-Event-ID": "1" },
  });
  assert.equal(stream.status(), 200);
  const sse = await stream.text();
  assert.match(sse, /event: committed/);
  assert.doesNotMatch(sse, /^id: 1$/m);
  await page.goto(base + "/runs/example");
  const finding = page.getByText("Finding 1. Missing confirmation", { exact: true }).locator("..");
  await finding.getByText("Export draft", { exact: true }).click();
  for (const include of [false, true]) {
    if (include) await finding.getByRole("checkbox").check();
    const download = page.waitForEvent("download");
    await finding.getByRole("link", { name: "Issue Markdown" }).click();
    const file = await download;
    assert.equal(file.suggestedFilename(), "issue.md");
    const body = await readFile(await file.path(), "utf8");
    assert.equal(body.includes("shots/confirmation.png"), include);
  }
  await finding.getByRole("link", { name: "Regression flow" }).click();
  await finding
    .getByRole("alert")
    .filter({ hasText: "Review template references before drafting this flow" })
    .waitFor();
  // One typed action the server shows and one it masks. The caption, the step's action list and the
  // label at the cursor must all repeat the server's label, not work out their own.
  const typedPage = await context.request.get(base + "/runs/typed");
  const flight = [
    ...(await typedPage.text()).matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g),
  ]
    .map(([, chunk]) => JSON.parse(chunk))
    .join("");
  const labels = [...flight.matchAll(/"label":("Type (?:[^"\\]|\\.)*")/g)].map(([, label]) =>
    JSON.parse(label)
  );
  assert.deepEqual(labels.slice(0, 2), ['Type "Ada"', 'Type "••••"']);
  assert.doesNotMatch(flight, /482913|hunter2|s3cret-pin/);
  for (const [t, field, label] of [
    [6000, "Name", labels[0]],
    [7000, "Code", labels[1]],
  ]) {
    await page.goto(`${base}/runs/typed?t=${t}`);
    await page.getByText("Recording ready", { exact: true }).first().waitFor({ state: "attached" });
    const caption = page.getByLabel("Replay caption");
    await caption.getByText(`${label} in “${field}”`, { exact: true }).waitFor();
    const row = page
      .getByRole("list", { name: "Actions in this step" })
      .locator('button[aria-current="true"]');
    assert.equal(await row.locator("span").nth(1).innerText(), label);
    const cursor = page.locator(".open-qa-action-label:not([hidden])");
    await cursor.first().waitFor();
    assert.deepEqual(await cursor.allTextContents(), [label]);
  }
  // Recordings nobody could align with the run play on their own clock. Bob's is 310 ms behind the
  // run's, so any jump to a run time would show another moment.
  await page.goto(base + "/runs/unaligned?t=18100&step=confirm-delivery&view=bob.web");
  {
    const player = page.getByLabel("Run player", { exact: true });
    const slider = page.getByRole("slider", { name: "Playback position" });
    const bob = player.getByRole("region", { name: "Recording: bob.web" });
    await bob.getByText("Recording ready", { exact: true }).waitFor({ state: "attached" });
    const clock = bob.frameLocator("iframe").locator("#clock");
    // At 5000 on its own clock it shows run time 5310; the page's clock changes every 50 ms.
    const stays = async () => {
      await clock.filter({ hasText: /^5300$/ }).waitFor({ timeout: 10000 });
      assert.equal(await slider.inputValue(), "5000");
    };
    assert.equal(await slider.inputValue(), "0", "a link's run time does not move the recording");
    await page
      .getByLabel("Replay caption")
      .getByText(/^The recordings could not be aligned with this run\./)
      .waitFor();
    // A gap in the recording does not hide that its times are its own.
    await bob.getByText("Parts of this recording are unavailable.", { exact: true }).waitFor();
    await bob
      .getByText("Not aligned with the run. Playing on its own clock.", { exact: true })
      .waitFor();
    assert.equal(await player.locator("[data-step], [data-step-end], [data-count]").count(), 0);
    for (const name of ["Jump to failure", "Previous step", "Next step"])
      assert.ok(await page.getByRole("button", { name, exact: true }).isDisabled(), name);
    await slider.press("ArrowRight");
    await stays();
    await player.focus();
    for (const key of ["[", "]", "ArrowLeft", "ArrowRight"]) await player.press(key);
    // Opens the step and its actor's view. The recording stays where it is.
    const steps = page.getByLabel("Run steps", { exact: true });
    await steps.getByRole("button", { name: /review-order/ }).click();
    await page.getByRole("tab", { name: "alice.web", exact: true, selected: true }).waitFor();
    // Step keys go by the time on screen, so they do not pick another step either.
    await player.focus();
    for (const key of ["[", "]"]) await player.press(key);
    assert.match(await steps.locator('button[aria-expanded="true"]').innerText(), /review-order/);
    const actions = steps.getByRole("list", { name: "Actions in this step" });
    for (const action of await actions.getByRole("button").all())
      assert.ok(await action.isDisabled(), "an action does not jump");
    await steps.getByRole("button", { name: /confirm-delivery/ }).click();
    await page.getByRole("tab", { name: /bob\.web/, selected: true }).waitFor();
    await stays();
    assert.equal(new URL(page.url()).searchParams.get("t"), null);
    await page.screenshot({ path: join(output, "unaligned.png") });
    await player.getByRole("button", { name: "Play", exact: true }).click();
    await page.waitForFunction(
      () => Number(document.querySelector("#playback-position").value) >= 5600
    );
    await player.getByRole("button", { name: "Pause", exact: true }).click();

    // The last frame arrived at 29950 and is placed 350 ms later. The player gets there.
    await page.goto(base + "/runs/unaligned?view=alice.web");
    const alice = player.getByRole("region", { name: "Recording: alice.web" });
    await alice.getByText("Recording ready", { exact: true }).waitFor({ state: "attached" });
    for (let i = 0; i < 6; i++) await slider.press("ArrowRight");
    assert.equal(await slider.inputValue(), "30000");
    await player.getByRole("button", { name: "Play", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector("#playback-position").value === "30300"
    );
    await player.getByRole("button", { name: "Play", exact: true }).waitFor();
    const last = alice.frameLocator("iframe").locator("#clock");
    await last.filter({ hasText: /^29950$/ }).waitFor({ timeout: 10000 });
  }
  // Someone watches a live run while it is still measuring. When the result comes, in the middle of
  // a phase, the same player goes on from the same moment.
  const offset = OFFSET;
  await page.route("**/api/projects/workshop/execution", (route) =>
    route.fulfill({ json: { state: "running" } })
  );
  for (const [name, id] of Object.entries(liveRuns)) {
    await page.goto(`${base}/runs/${id}?view=bob.web`);
    const player = page.getByLabel("Run player", { exact: true });
    const slider = page.getByRole("slider", { name: "Playback position" });
    const bob = player.getByRole("region", { name: "Recording: bob.web" });
    const button = (label) => player.getByRole("button", { name: label, exact: true });
    const runTime = async () => Number(await slider.getAttribute("data-run-time"));
    await bob.getByText("Recording ready", { exact: true }).waitFor({ state: "attached" });
    await page
      .getByLabel("Replay caption")
      .getByText(/^Still aligning the recordings with this run\./)
      .waitFor();
    assert.equal(await player.locator("[data-step]").count(), 0);
    await slider.press("ArrowRight");
    assert.equal(await runTime(), 5000);
    await player.getByLabel("Playback speed", { exact: true }).selectOption("2");
    // A player made anew would have another frame.
    await bob.locator("iframe").evaluate((frame) => (frame.dataset.kept = "yes"));
    const kept = () => bob.locator("iframe").getAttribute("data-kept");
    const aligned = () =>
      player.locator("[data-step]").first().waitFor({ state: "attached", timeout: 20000 });
    if (name === "paused") {
      const clock = bob.frameLocator("iframe").locator("#clock");
      await clock.filter({ hasText: /^5300$/ }).waitFor({ timeout: 10000 });
      await settleClock(liveDirectories[name], "measured");
      await aligned();
      assert.equal(await runTime(), 5000 + offset, "the same moment, in run time");
      await button("Play").waitFor();
      // Reloaded with the offset, the recording shows what it did.
      await bob.getByText("Recording ready", { exact: true }).waitFor({ state: "attached" });
      await clock.filter({ hasText: /^5300$/ }).waitFor({ timeout: 10000 });
      assert.equal(await runTime(), 5000 + offset, "still paused");
      await page
        .getByLabel("Run steps", { exact: true })
        .locator('button[aria-current="step"]')
        .waitFor();
      assert.equal(await page.locator("[data-unaligned-note]").count(), 0);
    } else {
      await button("Play").click();
      // Samples the player's time against the wall clock, before and after it is aligned.
      await page.evaluate(() => {
        const input = document.querySelector("#playback-position");
        window.samples = [];
        window.sampler = setInterval(() => {
          const steps = document.querySelector('[aria-label="Run player"] [data-step]');
          window.samples.push({
            wall: performance.now(),
            t: Number(input.dataset.runTime),
            aligned: !!steps,
            same: input.isConnected,
          });
        }, 20);
      });
      await page.waitForTimeout(1000);
      await settleClock(liveDirectories[name], "measured");
      await aligned();
      await page.waitForTimeout(1500);
      await button("Pause").waitFor();
      const samples = await page.evaluate(() => {
        clearInterval(window.sampler);
        return window.samples;
      });
      assert.ok(samples.every((s) => s.same));
      // At 2×, time minus twice the wall clock is constant. The screen can only lag behind it.
      const start = (rows) => Math.max(...rows.map(({ wall, t }) => t - 2 * wall));
      const before = samples.filter((s) => !s.aligned),
        after = samples.filter((s) => s.aligned);
      const late = after.filter((s) => s.wall > after.at(-1).wall - 750);
      for (const rows of [after, late]) {
        const moved = start(rows) - start(before);
        assert.ok(Math.abs(moved - offset) < 200, `playing moved by ${moved} ms, not ${offset}`);
      }
      await button("Pause").click();
    }
    assert.equal(await kept(), "yes", "the player was made anew");
    assert.equal(
      await player.getByLabel("Playback speed", { exact: true }).inputValue(),
      "2",
      "the speed was reset"
    );
  }
  // The same with no recording at first. The player counts run time, then the recording's own from
  // its start, then run time again: each change starts from where the last one left the player.
  for (const [name, id] of Object.entries(loggedRuns)) {
    await page.goto(`${base}/runs/${id}`);
    const player = page.getByLabel("Run player", { exact: true });
    const slider = page.getByRole("slider", { name: "Playback position" });
    const button = (label) => player.getByRole("button", { name: label, exact: true });
    const runTime = async () => Number(await slider.getAttribute("data-run-time"));
    const alice = player.getByRole("region", { name: "Recording: alice.web" });
    const steps = player.locator("[data-step]");
    await steps.first().waitFor({ state: "attached" });
    assert.equal(await alice.count(), 0);
    await slider.press("ArrowRight");
    assert.ok((await runTime()) >= 5000);
    await player.getByLabel("Playback speed", { exact: true }).selectOption("2");
    await page.evaluate(() => {
      window.samples = [];
      window.sampler = setInterval(() => {
        const player = document.querySelector('[aria-label="Run player"]');
        window.samples.push({
          wall: performance.now(),
          t: Number(document.querySelector("#playback-position").dataset.runTime),
          state: !player.querySelector("iframe")
            ? "log"
            : player.querySelector("[data-step]")
              ? "measured"
              : "measuring",
        });
      }, 20);
    });
    if (name === "playing") await button("Play").click();
    await page.waitForTimeout(500);
    await showRecordings(liveDirectories[id]);
    // Studio reads a live run again when something new is logged.
    await commitEvent(liveDirectories[id], { kind: "agent_text", by: "agent", text: "Done" });
    await alice.getByText("Recording ready", { exact: true }).waitFor({ state: "attached" });
    await page.waitForTimeout(1000);
    await settleClock(liveDirectories[id], "measured");
    await steps.first().waitFor({ state: "attached", timeout: 20000 });
    await page.waitForTimeout(1500);
    const samples = await page.evaluate(() => {
      clearInterval(window.sampler);
      return window.samples;
    });
    const [logged, measuring, measured] = ["log", "measuring", "measured"].map((state) =>
      samples.filter((s) => s.state === state)
    );
    assert.ok(logged.length && measuring.length && measured.length);
    if (name === "paused") {
      const times = [measuring, measured].map((rows) => [...new Set(rows.map((s) => s.t))]);
      assert.deepEqual(times, [[0], [offset]], "paused on the same moment");
      await button("Play").click();
      await page.waitForFunction(
        (from) => Number(document.querySelector("#playback-position").dataset.runTime) > from,
        offset
      );
      assert.ok((await runTime()) < offset + 2000, "Play goes on from the moment on screen");
    } else {
      assert.ok(measuring[0].t < 1000, `the recording starts at its start, not ${measuring[0].t}`);
      // At 2×, time minus twice the wall clock is constant. The screen can only lag behind it.
      const start = (rows) => Math.max(...rows.map(({ wall, t }) => t - 2 * wall));
      const late = measured.filter((s) => s.wall > measured.at(-1).wall - 750);
      for (const rows of [measured, late]) {
        const moved = start(rows) - start(measuring);
        assert.ok(Math.abs(moved - offset) < 200, `playing moved by ${moved} ms, not ${offset}`);
      }
    }
    await button("Pause").click();
  }
  await page.unroute("**/api/projects/workshop/execution");
  // Every state the clocks can be in, with the views open or closed: the player reaches the last
  // frame, and a step moves it only where the player counts run time.
  for (const { id, basis, duration, screen } of CLOCK_CASES) {
    await page.goto(`${base}/runs/${id}?view=alice.web`);
    const player = page.getByLabel("Run player", { exact: true });
    const slider = page.getByRole("slider", { name: "Playback position" });
    const alice = player.getByRole("region", { name: "Recording: alice.web" });
    const runTime = async () => Number(await slider.getAttribute("data-run-time"));
    if (screen !== null)
      await alice.getByText("Recording ready", { exact: true }).waitFor({ state: "attached" });
    await slider.press("End");
    assert.equal(await runTime(), duration, `${id}: end`);
    // An old log's view is hidden from when the log says it closed.
    const legacyClosed = id === "legacy-closed";
    if (screen === null) assert.equal(await alice.count(), 0, id);
    else
      await alice
        .frameLocator("iframe")
        .locator("#clock")
        .filter({ hasText: new RegExp(`^${screen}$`) })
        .waitFor({ state: legacyClosed ? "attached" : "visible", timeout: 10000 });
    const steps = page.getByLabel("Run steps", { exact: true });
    await steps.getByRole("button", { name: /review-order/ }).click();
    assert.equal(await runTime(), basis === "run" ? 1800 : duration, `${id}: step`);
  }
  for (const width of [1440, 390])
    for (const theme of ["light", "dark"]) {
      await context.addCookies([{ url: origin, name: "cv-theme", value: theme }]);
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      async function capture(name) {
        await page.locator("h1").waitFor();
        assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          name + " overflows at " + width
        );
        await page.screenshot({ path: join(output, `${name}-${width}-${theme}.png`) });
      }
      await page.goto(base + "/runs");
      await page
        .getByText("Checkout confirmation", { exact: true })
        .filter({ visible: true })
        .first()
        .waitFor();
      await capture("runs");
      await page.goto(base + "/settings");
      await page.waitForURL(base + "/settings/config");
      if (width === 390)
        await page.getByRole("combobox", { name: "Test environment", exact: true }).waitFor();
      await capture("config");
      await page.goto(base + "/flows/" + flowId);
      const run = page.getByRole("button", { name: "Run", exact: true });
      await page.getByRole("button", { name: "Copy run command" }).click();
      await page.getByLabel("Test environment", { exact: true }).selectOption("local");
      await page.getByRole("button", { name: "Copy command", exact: true }).waitFor();
      await page.keyboard.press("Escape");
      await run.click();
      await page.getByLabel("Test environment", { exact: true }).selectOption("prod");
      await page.getByText("Protected environments require the CLI.").waitFor();
      assert.equal(await page.getByRole("button", { name: "Review run" }).count(), 0);
      await page.getByLabel("Test environment", { exact: true }).selectOption("local");
      await page.getByRole("button", { name: "Review run" }).click();
      await page.getByRole("button", { name: "Start run" }).waitFor();
      await capture("review");
      await page.goto(base + "/runs/example");
      const slider = page.getByRole("slider", { name: "Playback position" });
      await slider.waitFor();
      await page
        .getByText("Recording ready", { exact: true })
        .first()
        .waitFor({ state: "attached" });
      const checkout = page
        .locator("#steps-title")
        .locator("..")
        .getByRole("button", { name: /Reserve a workshop seat/ });
      const steps = checkout.locator("xpath=ancestor::ol");
      const inspect = steps.getByRole("button", { name: /Inspect the confirmation/ });
      const colors = (row) =>
        row.evaluate((el) => {
          const style = getComputedStyle(el);
          return [style.backgroundColor, style.borderTopColor];
        });
      await checkout.click();
      await page.mouse.move(0, 0);
      const activeColors = await colors(checkout);
      const idleColors = await colors(inspect);
      assert.notEqual(activeColors[0], idleColors[0], "current step needs a distinct background");
      assert.notEqual(activeColors[1], idleColors[1], "current step needs a distinct border");
      await steps.screenshot({ path: join(output, `active-step-${width}-${theme}.png`) });
      assert.equal(await slider.inputValue(), "1000");
      assert.match(await checkout.innerText(), /“Order confirmed” is visible/);
      await page.getByText("Confirm that a workshop seat was reserved").waitFor();
      await capture("case");
      const testCase = page.locator('aside[aria-label="Run steps"] details').first();
      await testCase.locator("summary").click();
      assert.equal(await testCase.getAttribute("open"), null);
      await testCase.locator("summary").click();
      const instruction = checkout.getByText(/Reserve a workshop seat at/);
      assert.match(await instruction.textContent(), /工作坊/);
      assert.ok(await instruction.evaluate((el) => el.scrollWidth > el.clientWidth));
      const details = checkout
        .locator("..")
        .locator("details")
        .filter({ has: page.getByText("Step details", { exact: true }) });
      await details.locator("summary").click();
      await details.getByRole("button", { name: "Copy step details" }).click();
      await details.getByText("Copied", { exact: true }).waitFor();
      assert.match(await page.evaluate(() => navigator.clipboard.readText()), /%E5%B7%A5/);
      await capture("step-details");
      await details.locator("summary").click();
      // Arrow keys outside the scrubber step through the agent's actions.
      await page.getByLabel("Run player", { exact: true }).press("ArrowRight");
      assert.match(await page.getByLabel("Replay caption").innerText(), /Click “Reserve”/);
      const recordingFrame = page.frames().find((frame) => frame.url() === "about:srcdoc");
      await slider.press("End");
      await recordingFrame.waitForFunction(() => innerWidth === 390 && innerHeight === 844);
      await page.waitForFunction(() => {
        const stage = document.querySelector("[data-replay-stage]");
        const media = stage?.querySelector("iframe")?.getBoundingClientRect();
        const bounds = stage?.parentElement?.parentElement?.getBoundingClientRect();
        return (
          media && bounds && Math.abs(media.x + media.width / 2 - bounds.x - bounds.width / 2) < 2
        );
      });
      assert.match(await page.locator('button[aria-current="step"]').innerText(), /inspect/i);
      assert.deepEqual(await colors(inspect), activeColors);
      assert.deepEqual(await colors(checkout), idleColors);
      await slider.press("Home");
      assert.equal(await page.locator('button[aria-current="step"]').count(), 0);
      await slider.press("ArrowRight");
      assert.equal(await slider.inputValue(), "5000");
      if (width === 1440 && theme === "light") {
        await slider.press("Home");
        await slider.evaluate(async (input) => {
          const key = (key) =>
            input.dispatchEvent(
              new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
            );
          key(" ");
          await new Promise((resolve) => setTimeout(resolve, 75));
          key("ArrowRight");
        });
        assert.ok(
          Number(await slider.inputValue()) >= 5060,
          "slider seeks from the playing clock between renders"
        );
      }
      assert.match(await page.locator('button[aria-current="step"]').innerText(), /checkout/i);
      await page.getByRole("button", { name: "Jump to failure" }).click();
      await page.getByRole("button", { name: "Share", exact: true }).click();
      await page.getByText(/on this machine only/).waitFor();
      await capture("share");
      await page.keyboard.press("Escape");
      assert.equal(await page.getByRole("tablist", { name: "Recording views" }).count(), 0);
      await recordingFrame.waitForFunction(() => innerWidth === 1000 && innerHeight === 560);
      await recordingFrame.waitForFunction(() => {
        const panel = document
          .querySelector("[data-rrweb-surface]")
          ?.shadowRoot?.querySelector("#state");
        const heading = panel?.getRootNode().querySelector("h1");
        return (
          panel &&
          heading &&
          [panel, heading].every((node) => Number(getComputedStyle(node).opacity) > 0.99)
        );
      });
      const player = page.getByLabel("Run player", { exact: true });
      const pausedBar = await player
        .getByRole("region", { name: "Playback controls" })
        .boundingBox();
      const pausedStage = await player.locator("[data-replay-stage]").boundingBox();
      assert.ok(
        pausedBar.y >= pausedStage.y + pausedStage.height - 1,
        "paused controls cover the recording"
      );
      await player.focus();
      const pauseTime = Number(await slider.inputValue());
      await player.press("Shift+ArrowLeft");
      assert.equal(Number(await slider.inputValue()), pauseTime - 5000);
      await player.press("Shift+ArrowRight");
      assert.equal(Number(await slider.inputValue()), pauseTime);
      await slider.scrollIntoViewIfNeeded();
      const railBounds = await slider.boundingBox();
      const tick = await player.locator('[data-step="inspect"]').boundingBox();
      const markerX = tick.x + tick.width / 2;
      await page.mouse.move(markerX, railBounds.y + railBounds.height / 2);
      await player.locator("output").filter({ hasText: "inspect" }).waitFor();
      await slider.hover();
      // The hover tip leads with the run time, then names the step under the pointer.
      assert.match(await player.locator("output").innerText(), /^\d+:\d+(\n.+)*$/);
      if (width === 1440 && theme === "light") {
        // A finished step closes with an end tick drawn 4 px right of its box's left edge.
        const endTick = await player.locator('[data-step-end="checkout"]').boundingBox();
        assert.ok(endTick, "finished step shows an end tick");
        const endX = endTick.x + 4,
          railY = railBounds.y + railBounds.height / 2;
        assert.ok(endX < markerX - 10, "step end sits before the next step starts");
        // Between one step's end and the next step's start, the tip names no step.
        await page.mouse.move((endX + markerX) / 2, railY);
        await player.locator("output").waitFor();
        assert.match(await player.locator("output").innerText(), /^\d+:\d+$/);
        // A click on the end tick lands exactly on the step's end.
        await page.mouse.move(endX, railY);
        await player.locator("output").filter({ hasText: "checkout" }).waitFor();
        await page.mouse.down();
        await page.mouse.up();
        await page.waitForFunction(() => new URL(location.href).searchParams.get("t") === "31125");
      }
      if (width === 390 && theme === "light") {
        // A tap has no hover before it: the end tick still snaps where the finger lifts.
        const touch = await browser.newContext({
          serviceWorkers: "block",
          reducedMotion: "reduce",
          viewport: { width: 390, height: 844 },
          hasTouch: true,
          isMobile: true,
        });
        try {
          await touch.route(/^https?:/, (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
          );
          await touch.addCookies(await context.cookies());
          const phone = await touch.newPage();
          await phone.goto(base + "/runs/example?t=0");
          const rail = phone.locator("#playback-position");
          await rail.waitFor();
          await rail.scrollIntoViewIfNeeded();
          const bounds = await rail.boundingBox();
          const end = await phone.locator('[data-step-end="checkout"]').boundingBox();
          assert.ok(end, "phone shows the end tick");
          await phone.touchscreen.tap(end.x + 4, bounds.y + bounds.height / 2);
          await phone.waitForFunction(
            () => new URL(location.href).searchParams.get("t") === "31125",
            null,
            { timeout: 5000 }
          );
        } finally {
          await touch.close();
        }
      }
      await page.mouse.move(markerX, railBounds.y + railBounds.height / 2);
      await player.locator("output").filter({ hasText: "inspect" }).waitFor();
      await player.scrollIntoViewIfNeeded();
      await checkScreenCursor(page);
      await capture("player");
      const contentPositions = () =>
        page.evaluate(() =>
          ['[aria-label="Replay caption"]', "#steps-title"].map(
            (selector) => document.querySelector(selector).getBoundingClientRect().top + scrollY
          )
        );
      const pausedPositions = await contentPositions();
      await player.getByRole("button", { name: "Play", exact: true }).click();
      assert.deepEqual(await contentPositions(), pausedPositions, "content moved on play");
      await capture("player-playing");
      await player.getByRole("button", { name: "Pause", exact: true }).click();
      assert.deepEqual(await contentPositions(), pausedPositions, "content moved on pause");
      await slider.press("End");
      await recordingFrame.waitForFunction(() => innerWidth === 390 && innerHeight === 844);
      await player.getByRole("button", { name: "Full screen", exact: true }).click();
      await page.waitForFunction(() => document.fullscreenElement);
      const fullscreenBounds = await player.evaluate((root) => {
        const bar = root.querySelector('[aria-label="Playback controls"]').getBoundingClientRect();
        const caption = root.querySelector('[aria-label="Replay caption"]').getBoundingClientRect();
        const stage = root.querySelector("[data-replay-stage]").getBoundingClientRect();
        return {
          stageHeight: stage.height,
          stageBottom: stage.bottom,
          barTop: bar.top,
          barBottom: bar.bottom,
          captionBottom: caption.bottom,
          height: root.clientHeight,
          scrollHeight: root.scrollHeight,
        };
      });
      assert.ok(
        fullscreenBounds.stageHeight > fullscreenBounds.height / 2 &&
          Math.abs(fullscreenBounds.stageBottom - fullscreenBounds.barTop) <= 1 &&
          fullscreenBounds.barTop >= 0 &&
          fullscreenBounds.barBottom <= fullscreenBounds.height &&
          fullscreenBounds.captionBottom <= fullscreenBounds.height + 1 &&
          fullscreenBounds.scrollHeight === fullscreenBounds.height,
        "fullscreen recording, controls and caption must fit: " + JSON.stringify(fullscreenBounds)
      );
      await checkScreenCursor(page);
      await capture("player-fullscreen");
      await player.getByRole("button", { name: "Exit full screen", exact: true }).click();
      await page.waitForFunction(() => !document.fullscreenElement);
      if (width === 1440 && theme === "light") {
        await slider.press("Home");
        await player.getByRole("button", { name: "Play", exact: true }).click();
        const smooth = await slider.evaluate(async (input) => {
          const rail = input.parentElement;
          const thumb = rail.querySelector(":scope > span");
          const fill = rail.querySelector(":scope > div > span");
          const samples = [];
          for (let i = 0; i < 24; i++) {
            await new Promise(requestAnimationFrame);
            samples.push([
              input.value,
              thumb.getBoundingClientRect().x,
              fill.getBoundingClientRect().width,
            ]);
          }
          return samples.some(
            ([time, x, width], i) =>
              i > 0 &&
              time === samples[i - 1][0] &&
              x > samples[i - 1][1] &&
              width > samples[i - 1][2]
          );
        });
        assert.ok(smooth, "both playhead and fill advance between run-detail clock updates");
        await page.waitForFunction(
          // The idle stretch from 4.4s to 30.6s plays back as one shortened second.
          () => Number(document.querySelector("#playback-position").value) >= 6500
        );
        const frame = await player.locator("iframe").boundingBox();
        const bar = await player.getByRole("region", { name: "Playback controls" }).boundingBox();
        assert.ok(Math.abs(frame.y + frame.height - bar.y) <= 1, "controls touch playing frame");
        await player.hover();
        await player.getByRole("button", { name: "Pause", exact: true }).click();
        await player.focus();
        await player.press("Space");
        await player.getByRole("button", { name: "Pause", exact: true }).waitFor();
        await player.press("Space");
      }
      await page.locator("summary").filter({ hasText: "Run diagnostics" }).click();
      await page.getByRole("tab", { name: "Cost", exact: true }).click();
      await page.getByRole("tabpanel", { name: "Cost" }).waitFor();
      await capture("cost");
      await page.goto(base + "/runs/multi?t=4100");
      const views = page.getByRole("tablist", { name: "Recording views" });
      await views.getByRole("tab", { name: "alice.email", exact: true }).click();
      if (width === 1440) await page.getByRole("button", { name: "Compare views" }).click();
      await page.waitForFunction(
        (count) =>
          [...document.querySelectorAll('[role="status"]')].filter(
            (node) => node.textContent === "Recording ready"
          ).length === count,
        width === 1440 ? 4 : 1
      );
      await views.scrollIntoViewIfNeeded();
      await capture("views");
      if (width === 1440 && theme === "light") {
        await page.goto(base + "/runs/multi?t=4200");
        await page
          .getByText("Recording ready", { exact: true })
          .first()
          .waitFor({ state: "attached" });
        const replay = page.frames().find((frame) => frame.url() === "about:srcdoc");
        assert.equal(
          await replay
            .locator("#replay > :not([data-staging]) [data-rrweb-surface]")
            .evaluate((el) => el.scrollTop),
          120,
          "seek restores the document scroll event"
        );
        await replay.evaluate(() => {
          const root = document.querySelector("#replay");
          window.handoff = { staged: false, lost: false, frames: 0 };
          const active = () =>
            root.querySelector(":scope > :not([data-staging]) [data-rrweb-surface]");
          const checkStage = () => {
            const staging = root.querySelector(":scope > [data-staging]");
            if (staging && active()?.shadowRoot?.querySelector("h1")) {
              window.handoff.staged ||= getComputedStyle(staging).opacity === "0";
            }
          };
          new MutationObserver(checkStage).observe(root, { childList: true });
          const watch = () => {
            window.handoff.frames++;
            if (!active()?.shadowRoot?.querySelector("h1")) window.handoff.lost = true;
            requestAnimationFrame(watch);
          };
          watch();
        });
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await replay.waitForFunction(() => {
          const current = document.querySelector(
            "#replay > :not([data-staging]) [data-rrweb-surface]"
          );
          return (
            window.handoff.staged &&
            Number(current?.shadowRoot?.querySelector("#clock")?.textContent) >= 5200 &&
            current.scrollTop === 100
          );
        });
        const handoff = await replay.evaluate(() => window.handoff);
        assert.ok(handoff.staged && !handoff.lost && handoff.frames > 10, JSON.stringify(handoff));
        await checkScreenCursor(page);
        await capture("checkpoint");
      }
    }
  await page.goto(base + "/settings/environment");
  await page
    .locator("code")
    .filter({ hasText: /^open-qa doctor --save / })
    .waitFor();
  const orphanId = "run_00000000-0000-4000-8000-000000000001";
  const orphan = await runFixture(root, orphanId);
  const metadataPath = join(orphan.directory, "run.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  delete metadata.result;
  const logPath = join(orphan.directory, "events.ndjson");
  const firstEvent = (await readFile(logPath, "utf8")).split("\n", 1)[0] + "\n";
  await writeFile(logPath, firstEvent);
  metadata.eventIndex = { bytes: Buffer.byteLength(firstEvent), count: 1, lastSeq: 1, lastT: 0 };
  await writeFile(metadataPath, JSON.stringify(metadata));
  let orphanPolls = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.endsWith("/" + orphanId + "/stream")) orphanPolls++;
  });
  await page.goto(base + "/runs/" + orphanId);
  await page.getByText(/Not running in this Studio session/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Go live" }).count(), 0);
  const stoppedAt = orphanPolls;
  await page.waitForTimeout(1800);
  assert.equal(orphanPolls, stoppedAt);
  await page.goto(base + "/flows/" + flowId);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await page.getByLabel("Test environment", { exact: true }).selectOption("local");
  await page.getByRole("button", { name: "Review run" }).click();
  await page.getByRole("button", { name: "Start run" }).click();
  await page.waitForURL(/\/runs\/run_[a-f0-9-]+$/);
  const activeId = new URL(page.url()).pathname.split("/").at(-1);
  await page.getByRole("heading", { level: 1, name: "Checkout" }).waitFor();
  await page.getByRole("button", { name: "Stop run" }).click();
  const deadline = Date.now() + 25000;
  let phase;
  do {
    const status = await request({ action: "status", runId: activeId });
    assert.equal(status.status, 200);
    phase = status.data.state;
    if (!["starting", "running", "stopping"].includes(phase)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.equal(phase, "finished");
  const saved = JSON.parse(await readFile(join(root, "runs", activeId, "run.json"), "utf8"));
  assert.equal(saved.result.verdict, "canceled");
  const final = await context.request.get(
    origin + "/api/projects/workshop/runs/" + activeId + "/stream"
  );
  assert.match(await final.text(), /"finished":true/);
  const invalidFlow = (await readFile(join(root, "checkout.flow.yaml"), "utf8"))
    .replace("key: checkout", "key: unsupported")
    .replace("surface: web", "surface: testapp");
  await writeFile(join(root, "unsupported.flow.yaml"), invalidFlow);
  const review = await request({
    action: "review",
    flowId: createHash("sha256").update("unsupported").digest("hex"),
    target: "local",
  });
  assert.equal(review.status, 200);
  const failed = await request({
    action: "start",
    ticket: review.data.ticket,
    key: crypto.randomUUID(),
    accepted: true,
  });
  assert.equal(failed.status, 200);
  await page.goto(base + "/runs/" + failed.data.runId);
  await page.getByText(/This flow uses an unsupported local view surface/).waitFor();
  await context.clearCookies();
  assert.equal((await request({ action: "status", runId: activeId })).status, 401);
  console.log(
    "Verified Studio session, production guard, confirmation, SSE resume and synthetic screenshots."
  );
} finally {
  target.close();
  await browser?.close();
  child.kill("SIGTERM");
  if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
  await rm(root, { force: true, recursive: true });
}
