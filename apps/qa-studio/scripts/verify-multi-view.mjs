import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { multiViewFixture } from "./multi-view-fixture.mjs";
const app = path.resolve(import.meta.dirname, ".."),
  repo = path.resolve(app, "../..");
const cache = process.env.QA_STUDIO_EVIDENCE_TMP ?? path.join(app, ".next");
const out = process.env.STUDIO_EVIDENCE_DIR ?? path.join(app, "docs/evidence/1028");
await mkdir(cache, { recursive: true });
await mkdir(out, { recursive: true });
const root = await mkdtemp(path.join(cache, "multi-view-"));
await writeFile(path.join(root, "config.yaml"), "projectId: replay\ntimeZone: Asia/Taipei\n");
await multiViewFixture(root);
await multiViewFixture(root, "five", { fifth: true });
await multiViewFixture(root, "no-bob", { fifth: true, unrecorded: "bob.web" });
const broken = await multiViewFixture(root, "broken");
await writeFile(path.join(broken.stage, "views/alice.email/000007.ndjson.gz"), "corrupt");
await promisify(execFile)(
  "pnpm",
  [
    "--filter",
    "@corvo/qa",
    "exec",
    "tsx",
    "--eval",
    'import {generateReport} from "./src/report/generate.ts"; generateReport(process.argv[1], "multi");',
    root,
  ],
  { cwd: repo }
);
const report = { checks: [], captures: [], driftSamples: [], node: process.version, browser: "" };
const check = (name, value) => {
  assert.ok(value, name);
  report.checks.push(name);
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
  report.browser = browser.version();
  const context = await browser.newContext({
    viewport: { width: 390, height: 900 },
    locale: "en-US",
    timezoneId: "Asia/Taipei",
    reducedMotion: "reduce",
  });
  await context.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.copied = text;
        },
      },
    })
  );
  const page = await context.newPage(),
    requests = [],
    external = [],
    errors = [];
  const capture = async (name) => {
    const viewport = page.viewportSize();
    // Chromium can omit off-screen opaque iframe surfaces in full-page captures.
    // Paint the whole page at the same width before taking the evidence image.
    await page.setViewportSize({
      width: viewport.width,
      height: await page.evaluate(() => document.documentElement.scrollHeight),
    });
    await page.evaluate(async () => {
      window.scrollTo(0, 0);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    await page.screenshot({ path: path.join(out, `${name}.png`), fullPage: true });
    await page.setViewportSize(viewport);
    report.captures.push(`${name}.png`);
  };
  const indexRequests = [];
  page.on("request", (r) => {
    if (r.url().includes("/block?")) requests.push(r.url());
    if (r.url().includes("/index?")) indexRequests.push(r.url());
    if (/^https?:/.test(r.url()) && !r.url().startsWith(origin)) external.push(r.url());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(bootstrap);
  await page.waitForURL("**/projects/replay/runs");
  check("neutral Studio document title", (await page.title()) === "open-qa");
  const visit = async (id = "multi", query = "") => {
    await page.goto(`${origin}/projects/replay/runs/${id}${query}`);
    await page.getByRole("button", { name: "Jump to failure", exact: true }).waitFor();
  };
  const frames = () => page.frames().filter((f) => f !== page.mainFrame());
  const ready = async (count) => {
    await page.waitForFunction(
      (n) =>
        [...document.querySelectorAll('[role="status"]')].filter(
          (e) => e.textContent === "Recording ready"
        ).length === n,
      count
    );
    await page.waitForFunction(
      (n) => document.querySelectorAll('iframe[sandbox="allow-scripts"]').length === n,
      count
    );
  };
  const seek = async (t) => {
    await page.locator("#playback-position").focus();
    await page.keyboard.press("Home");
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page
      .getByLabel("Go to time", { exact: true })
      .fill(
        `00:${String(Math.floor(t / 1000)).padStart(2, "0")}.${String(t % 1000).padStart(3, "0")}`
      );
    await page.getByRole("button", { name: "Go", exact: true }).click();
    await page.keyboard.press("Escape");
  };
  const select = async (name) => {
    await page
      .getByRole("tablist", { name: "Recording views" })
      .getByRole("tab")
      .filter({ hasText: name })
      .click();
    await page.locator(`iframe[title="${name} recording"]`).waitFor();
  };
  const clocks = async () =>
    Promise.all(frames().map((f) => f.locator("#clock").textContent().then(Number)));
  const aligned = async (t) => {
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[role="status"]')].every((e) => e.textContent !== "Seeking…")
    );
    const values = await clocks();
    check(
      `recorded clocks at ${t}`,
      values.length === 4 && values.every((n) => Math.abs(n - t) <= 200)
    );
    check(`view drift at ${t}`, Math.max(...values) - Math.min(...values) <= 200);
    report.driftSamples.push({ t, values, drift: Math.max(...values) - Math.min(...values) });
  };
  await visit();
  await ready(1);
  check(
    "phone opens failure view",
    (await page.locator('iframe[title="bob.web recording"]').count()) === 1
  );
  check(
    "phone loads only failure view chunks",
    requests.length > 0 && requests.every((r) => new URL(r).searchParams.get("view") === "bob.web")
  );
  check(
    "late seek skips old checkpoint chunks",
    requests.every((r) => Number(new URL(r).searchParams.get("id")) >= 6)
  );
  await select("alice.email");
  await ready(1);
  check(
    "switch preserves run time and URL",
    new URL(page.url()).searchParams.get("view") === "alice.email" &&
      new URL(page.url()).searchParams.get("t") === "18125"
  );
  check("switch releases inactive frame", frames().length === 1);
  await page.getByRole("button", { name: "Jump to failure", exact: true }).click();
  await ready(1);
  check(
    "failure restores step and view",
    new URL(page.url()).searchParams.get("view") === "bob.web" &&
      new URL(page.url()).searchParams.get("step") === "confirm-delivery" &&
      new URL(page.url()).searchParams.get("t") === "18125"
  );
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await select("alice.web");
  await ready(1);
  check(
    "switch preserves playing",
    await page.getByRole("button", { name: "Pause", exact: true }).isVisible()
  );
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("button", { name: "Copy link" }).click();
  check(
    "plain share link omits playback position",
    await page.evaluate(() => !new URL(window.copied).search)
  );
  await page.getByRole("checkbox", { name: /Start at current time/ }).check();
  await page.getByRole("button", { name: "Copy link" }).click();
  check(
    "copy includes active view and current clock",
    await page.evaluate(
      () =>
        new URL(window.copied).searchParams.get("view") === "alice.web" &&
        Number(new URL(window.copied).searchParams.get("t")) > 18125
    )
  );
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === "Share");
  const tabs = page.getByRole("tablist", { name: "Recording views" });
  const selected = tabs.getByRole("tab", { selected: true });
  await selected.focus();
  const prior = await selected.innerText();
  await page.keyboard.press("ArrowRight");
  await tabs.getByRole("tab", { name: prior, exact: true, selected: false }).waitFor();
  await ready(1);
  check(
    "arrow selects an adjacent view and retains keyboard focus",
    prior !== (await selected.innerText()) &&
      (await selected.evaluate((e) => e === document.activeElement))
  );
  const switchStarted = performance.now();
  for (let i = 0; i < 20; i++) {
    const target = i % 2 ? "alice.email" : "bob.web",
      before = requests.length;
    await select(target);
    await ready(1);
    check(`phone switch ${i + 1} keeps one player`, frames().length === 1);
    check(
      `phone switch ${i + 1} only loads active chunks`,
      requests.slice(before).every((r) => new URL(r).searchParams.get("view") === target)
    );
  }
  report.switching = {
    count: 20,
    ms: Math.round(performance.now() - switchStarted),
    memory: await page.evaluate(() =>
      performance.memory
        ? {
            usedJSHeapSize: performance.memory.usedJSHeapSize,
            jsHeapSizeLimit: performance.memory.jsHeapSizeLimit,
          }
        : null
    ),
    limitation:
      "Chromium renderer heap only; decoded chunk cache is bounded separately, not a browser memory guarantee.",
  };
  await page.setViewportSize({ width: 1280, height: 1000 });
  await visit("multi", "?t=18000");
  // Desktop focus keeps the other views mounted as live thumbnails.
  await ready(4);
  const beforeDesktopIndexes = indexRequests.length;
  await page.getByRole("button", { name: "Compare views" }).click();
  await ready(4);
  check(
    "desktop comparison mounts each view once",
    indexRequests.length - beforeDesktopIndexes === 4
  );
  check(
    "desktop actor rows and observer last",
    (await page.locator('section[aria-label="alice"]').count()) === 1 &&
      (await page.locator('section[aria-label="Unassigned view"]').count()) === 1
  );
  const bobBox = await page.locator('iframe[title="bob.web recording"]').boundingBox(),
    observerBox = await page.locator('iframe[title="observer recording"]').boundingBox();
  check(
    "desktop singleton actors share the second grid row",
    bobBox && observerBox && Math.abs(bobBox.y - observerBox.y) < 2 && observerBox.x > bobBox.x
  );
  for (const t of [18000, 8000, 22000, 12000]) {
    await seek(t);
    await ready(4);
    await aligned(t);
  }
  const scroll = () =>
    frames()[0]
      .locator("#scroll")
      .evaluate((e) => e.scrollTop);
  check("scroll restored at late checkpoint", (await scroll()) === 320);
  await seek(8000);
  await ready(4);
  await aligned(8000);
  check("backward seek restores scroll", (await scroll()) === 0);
  await seek(3000);
  await ready(4);
  const cursors = page.locator("[data-replay-stage] .open-qa-cursor");
  const position = (i) =>
    cursors
      .nth(i)
      .evaluate((el) => ({ x: parseFloat(el.style.left), y: parseFloat(el.style.top) }));
  const cursor = await position(1);
  check("fallback cursor holds between semantic targets", cursor.x === 80 && cursor.y === 180);
  const native = await position(0);
  check("native rrweb cursor takes precedence over semantic targets", native.y === 160);
  const pixel = await position(2);
  check("pixel target converts image to viewport", pixel.x === 80 && pixel.y === 180);
  await seek(4100);
  await ready(4);
  check(
    "click indicator uses seek time",
    (await cursors.nth(1).getAttribute("data-click")) === "true"
  );
  await cursors.nth(1).scrollIntoViewIfNeeded();
  const arrow = await cursors
    .nth(1)
    .locator("svg")
    .evaluate((svg) => {
      const rect = svg.getBoundingClientRect();
      const cursor = svg.parentElement;
      const frame = cursor.closest("[data-replay-stage]").querySelector("iframe");
      const bounds = frame.getBoundingClientRect();
      const scale = bounds.width / frame.clientWidth;
      cursor.style.pointerEvents = "auto";
      frame.style.pointerEvents = "auto";
      const painted = document.elementsFromPoint(rect.left + 16, rect.top + 16);
      cursor.style.removeProperty("pointer-events");
      frame.style.pointerEvents = "none";
      return {
        width: rect.width,
        aboveRecording:
          painted.indexOf(cursor) >= 0 && painted.indexOf(cursor) < painted.indexOf(frame),
        tipError: Math.hypot(
          rect.left + rect.width / 16 - bounds.left - parseFloat(cursor.style.left) * scale,
          rect.top + rect.height / 16 - bounds.top - parseFloat(cursor.style.top) * scale
        ),
      };
    });
  check(
    "clicked arrow is 24–28 screen pixels in Compare",
    arrow.width >= 24 && arrow.width <= 28.1
  );
  check("clicked arrow tip stays on its recorded point", arrow.tipError < 0.1);
  check("cursor layer paints above the recording iframe", arrow.aboveRecording);
  await seek(3000);
  await ready(4);
  await page.getByRole("button", { name: "Focus view", exact: true }).click();
  await ready(4);
  await page.getByRole("button", { name: "Compare views", exact: true }).click();
  await page.waitForFunction(() => {
    const bar = document.querySelector('[aria-label="Playback controls"]').getBoundingClientRect();
    const stages = [...document.querySelectorAll("[data-replay-stage]")];
    return (
      stages.length > 1 &&
      stages.every((stage) => stage.getBoundingClientRect().bottom <= bar.top + 1)
    );
  });
  await ready(4);
  await seek(0);
  await ready(4);
  check(
    "before view opening shows a placeholder",
    (
      await Promise.all(
        frames()
          .slice(0, 3)
          .map((f) => f.locator("#replay").innerText())
      )
    ).every((s) => s.includes("Not opened yet"))
  );
  await seek(26000);
  await ready(4);
  const endedClock = await frames()[3].locator("#clock").textContent();
  check(
    "closed view explains its availability interval",
    await page.getByText("Recording unavailable for this interval", { exact: true }).isVisible()
  );
  await seek(28000);
  await ready(4);
  check(
    "closed view clock stays frozen",
    (await frames()[3].locator("#clock").textContent()) === endedClock
  );
  await seek(18125);
  await ready(4);
  // Recorded code cannot access the host, cookies, networking or top navigation.
  check(
    "each frame stays opaque and inert",
    await page
      .locator("iframe")
      .evaluateAll((nodes) => nodes.every((f) => f.getAttribute("sandbox") === "allow-scripts"))
  );
  check(
    "recorded scripts remain disabled",
    (await Promise.all(frames().map((f) => f.evaluate(() => window.pwned)))).every((v) => !v)
  );
  check(
    "frame cannot read Studio cookies",
    (
      await Promise.all(
        frames().map((f) =>
          f.evaluate(() => {
            try {
              return parent.document.cookie;
            } catch {
              return "blocked";
            }
          })
        )
      )
    ).every((v) => v === "blocked")
  );
  for (const width of [390, 1024, 1280, 1440])
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 1000 });
      await ready(width < 768 ? 1 : 4);
      for (const frame of frames()) {
        await frame.locator("#clock").waitFor({ state: "visible" });
      }
      if (width >= 768) await aligned(18125);
      await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
      await page.evaluate(async () => {
        await document.fonts.ready;
        window.scrollTo(0, 0);
        document.activeElement?.blur();
      });
      const name = `multi-${width}-${theme}`;
      check(
        `${name} no page overflow`,
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
      );
      const axe = await new AxeBuilder({ page }).analyze();
      const violations = axe.violations.filter((v) => ["serious", "critical"].includes(v.impact));
      if (violations.length)
        console.error(
          JSON.stringify(
            violations.map((v) => ({
              id: v.id,
              nodes: v.nodes.map((n) => ({ target: n.target, failure: n.failureSummary })),
            })),
            null,
            2
          )
        );
      check(`${name} axe serious/critical`, !violations.length);
      await capture(name);
    }
  for (const width of [767, 768, 1279, 1280]) {
    await page.setViewportSize({ width, height: 1000 });
    await ready(width < 768 ? 1 : 4);
    check(
      `breakpoint ${width} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
  }
  await page.setViewportSize({ width: 1280, height: 1000 });
  // Alice's and Bob's steps overlap and Bob's started later. Each view shows its own actor's
  // step and narration, not the latest-started step.
  for (const [view, step, said] of [
    ["alice.web", "review-order", "Alice checks the order total."],
    ["bob.web", "confirm-delivery", "Bob looks for the delivery note."],
  ]) {
    await visit("multi", `?t=4100&view=${view}`);
    await ready(4);
    await page.locator('button[aria-current="step"]').waitFor();
    check(
      `parallel step follows ${view}`,
      (await page.locator('button[aria-current="step"]').innerText()).includes(step)
    );
    check(
      `parallel narration follows ${view}`,
      (await page.locator("[data-narration]").innerText()).includes(said)
    );
  }
  // An action on another actor's view brings that view, its step and its narration along.
  await visit("multi", "?t=4500&view=alice.web");
  await ready(4);
  const param = (name) => new URL(page.url()).searchParams.get(name);
  await page.evaluate(() => document.activeElement?.blur());
  for (const key of ["ArrowLeft", "ArrowLeft", "ArrowLeft", "ArrowRight", "ArrowRight"]) {
    if (param("view") === "bob.web") break;
    await page.keyboard.press(key);
    await page.waitForFunction(() => new URL(location.href).searchParams.has("t"));
  }
  await page.waitForFunction(() => new URL(location.href).searchParams.get("view") === "bob.web");
  check(
    "action jump to another view takes that view's step",
    param("step") === "confirm-delivery" &&
      (await page.locator('button[aria-current="step"]').innerText()).includes("confirm-delivery")
  );
  check(
    "action jump to another view takes that actor's narration",
    (await page.locator("[data-narration]").innerText()).includes(
      "Bob looks for the delivery note."
    )
  );
  check(
    "action jump to another view puts it in the main player",
    (await page.locator('[data-view-preview="bob.web"]').count()) === 0 &&
      (await page.locator('[data-view-preview="alice.web"]').count()) === 1
  );
  // Four views: the other three stay live previews and move while playing.
  check(
    "four views keep live previews",
    frames().length === 4 && (await page.locator("[data-shot-thumbnail]").count()) === 0
  );
  const previewClock = () =>
    page
      .frameLocator('[data-view-preview="alice.web"] iframe')
      .locator("#clock")
      .textContent()
      .then(Number);
  const previewBefore = await previewClock();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  let previewAfter = previewBefore;
  const previewDeadline = Date.now() + 5000;
  while (previewAfter <= previewBefore && Date.now() < previewDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    previewAfter = await previewClock();
  }
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  check("four-view previews advance while playing", previewAfter > previewBefore);
  // Five views: only the main view plays; the other four show their latest screenshot.
  await visit("five", "?t=4500&view=alice.web");
  await ready(1);
  const thumbnails = page.locator("[data-shot-thumbnail]");
  check(
    "five views mount one player and four screenshots",
    frames().length === 1 && (await thumbnails.count()) === 4
  );
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("[data-shot-thumbnail] img")].filter(
        (img) => img.complete && img.naturalWidth > 0
      ).length === 3
  );
  check(
    "five-view screenshots decode, and a view without actions says so",
    (await thumbnails.filter({ hasText: "No screenshot yet" }).count()) === 1
  );
  check(
    "five-view thumbnails warn only for unverified and legacy screenshots",
    (await thumbnails.locator("[data-unmasked-screenshots]").count()) === 2 &&
      (await page.locator('[data-view-preview="bob.web"] [data-unmasked-screenshots]').count()) === 1 &&
      (await page.locator('[data-view-preview="carol.web"] [data-unmasked-screenshots]').count()) === 1
  );
  await page.getByRole("button", { name: "Show carol.web", exact: true }).click();
  await page.locator('iframe[title="carol.web recording"]').waitFor();
  await ready(1);
  check(
    "choosing a screenshot makes it the main player",
    param("view") === "carol.web" &&
      frames().length === 1 &&
      (await thumbnails.count()) === 4 &&
      (await page.locator('[data-view-preview="carol.web"]').count()) === 0 &&
      (await page.locator('[data-view-preview="alice.web"]').count()) === 1
  );
  // Carol has no step: at 4.5 s Bob's is running and he spoke last, and neither is hers.
  const caption = page.getByLabel("Replay caption");
  check(
    "a view whose actor has no step says so instead of borrowing one",
    (await caption.innerText()).includes("carol has no step at this time") &&
      (await page.getByLabel("Run steps").innerText()).includes("carol has no step at this time") &&
      (await page.locator('button[aria-current="step"]').count()) === 0 &&
      param("step") === null
  );
  check(
    "a view whose actor said nothing shows no other actor's words",
    (await page.locator("[data-narration]").innerText()).trim() === ""
  );
  // Bob's start tick, clicked while Carol is on screen, brings Bob's view along.
  const shows = async (name, step, said) => {
    await page.locator(`iframe[title="${name} recording"]`).waitFor();
    await ready(1);
    return (
      frames().length === 1 &&
      (await page.locator(`[data-view-preview="${name}"]`).count()) === 0 &&
      (await page.locator('button[aria-current="step"]').innerText()).includes(step) &&
      (await caption.innerText()).includes(step) &&
      (await page.locator("[data-narration]").innerText()).includes(said)
    );
  };
  const rail = page.locator("#playback-position");
  await rail.scrollIntoViewIfNeeded();
  const tick = await page.locator('[data-step="confirm-delivery"]').boundingBox();
  const track = await rail.boundingBox();
  await page.mouse.click(tick.x + tick.width / 2, track.y + track.height / 2);
  await page.waitForFunction(() => new URL(location.href).searchParams.get("t") === "1900");
  check(
    "a chapter tick of another actor opens that actor's view",
    (await shows("bob.web", "confirm-delivery", "")) &&
      param("view") === "bob.web" &&
      param("step") === "confirm-delivery"
  );
  // A link whose step and view disagree follows the step.
  await visit("five", "?t=4500&view=carol.web&step=confirm-delivery");
  check(
    "a link with another actor's step opens that actor's view and narration",
    await shows("bob.web", "confirm-delivery", "Bob looks for the delivery note.")
  );
  await visit("five", "?t=4500&view=carol.web");
  await page.locator('iframe[title="carol.web recording"]').waitFor();
  await ready(1);
  check(
    "a link to a view without a step keeps the view and borrows nothing",
    (await caption.innerText()).includes("carol has no step at this time") &&
      (await page.locator('button[aria-current="step"]').count()) === 0 &&
      (await page.locator("[data-narration]").innerText()).trim() === ""
  );
  await capture("five-views-1280-light");
  // Bob was never recorded: his step is highlighted over an empty state, not over Carol's screen.
  const absent = async () => {
    await page.getByText("bob has no recording", { exact: true }).waitFor();
    return (
      frames().length === 0 &&
      (await page.locator("[data-view-preview]").count()) === 0 &&
      (await page.locator('button[aria-current="step"]').innerText()).includes(
        "confirm-delivery"
      ) &&
      (await caption.innerText()).includes("confirm-delivery") &&
      !(await page.locator("[data-narration]").innerText()).includes("Alice")
    );
  };
  await visit("no-bob", "?t=4500&view=carol.web");
  await page.locator('iframe[title="carol.web recording"]').waitFor();
  await ready(4);
  await rail.scrollIntoViewIfNeeded();
  const bobTick = await page.locator('[data-step="confirm-delivery"]').boundingBox();
  const bobRail = await rail.boundingBox();
  await page.mouse.click(bobTick.x + bobTick.width / 2, bobRail.y + bobRail.height / 2);
  check(
    "a chapter tick of an actor without a recording shows an empty state",
    (await absent()) && param("step") === "confirm-delivery" && param("view") === null
  );
  await page.getByRole("button", { name: "Show carol.web", exact: true }).click();
  await page.locator('iframe[title="carol.web recording"]').waitFor();
  check(
    "the empty state leads back to a recorded view and its own step",
    param("view") === "carol.web" &&
      (await caption.innerText()).includes("carol has no step at this time") &&
      (await page.getByText("bob has no recording").count()) === 0
  );
  await visit("no-bob", "?t=4500&view=carol.web&step=confirm-delivery");
  check("a link to a step without a recording shows an empty state", await absent());
  await capture("no-recording-1280-light");
  await visit("broken");
  await page.getByRole("button", { name: "Compare views" }).click();
  await page
    .getByRole("status")
    .filter({ hasText: /^Recording unavailable$/ })
    .waitFor();
  await ready(3);
  check("corrupt view retains healthy players", frames().length === 3);
  const beforeBrokenPlayback = await clocks();
  // The slider holds display time, which shortens idle stretches.
  const brokenStart = Number(await page.locator("#playback-position").inputValue());
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForFunction(
    (before) => Number(document.querySelector("#playback-position").value) > before + 100,
    brokenStart
  );
  let afterBrokenPlayback;
  const clockDeadline = Date.now() + 5000;
  do {
    afterBrokenPlayback = await clocks();
    if (afterBrokenPlayback.every((n, i) => n > beforeBrokenPlayback[i])) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < clockDeadline);
  check(
    "healthy clocks keep advancing beside corrupt view",
    afterBrokenPlayback.every((n, i) => n > beforeBrokenPlayback[i])
  );
  check(
    "corrupt view does not stop master clock",
    await page.getByRole("button", { name: "Pause", exact: true }).isVisible()
  );
  check(
    "corrupt view keeps failed verdict",
    await page.getByRole("button", { name: "Jump to failure", exact: true }).isVisible()
  );
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await capture("broken-1280-dark");
  await seek(8000);
  await ready(4);
  await aligned(8000);
  check("failed Studio view recovers when seeking outside corrupt block", frames().length === 4);
  await seek(18125);
  await ready(3);
  check("returning to corrupt block remains isolated", frames().length === 3);
  const offline = await browser.newContext({
    offline: true,
    viewport: { width: 390, height: 900 },
  });
  const exported = await offline.newPage();
  await exported.goto(pathToFileURL(path.join(root, "runs/multi/report.html")).href);
  check(
    "offline report shares initial failure time",
    (await exported.locator("#report").getAttribute("data-time")) === "18125"
  );
  check(
    "offline report shares initial failure view",
    (await exported.locator("#view").inputValue()) === "bob.web"
  );
  check(
    "offline report phone has one player",
    (await exported.locator(".view-cell iframe").count()) === 1
  );
  await exported.locator("#view").selectOption("alice.email");
  check(
    "offline report switch keeps clock",
    (await exported.locator("#report").getAttribute("data-time")) === "18125"
  );
  await exported.locator("#go-failure").click();
  check(
    "offline report failure restores view and milliseconds",
    (await exported.locator("#view").inputValue()) === "bob.web" &&
      (await exported.locator("#report").getAttribute("data-time")) === "18125"
  );
  await exported.locator('[data-step="confirm-delivery"]').click();
  check(
    "offline report step start uses run milliseconds",
    (await exported.locator("#report").getAttribute("data-time")) === "1900"
  );
  await exported.locator('.step.failed [data-step-action="end"]').click();
  check(
    "offline report step end uses run milliseconds",
    (await exported.locator("#report").getAttribute("data-time")) === "18125"
  );
  await exported.locator("#view").selectOption("alice.email");
  await exported.locator('.step.failed [data-step-action="failure"]').click();
  check(
    "offline report step failure restores view and milliseconds",
    (await exported.locator("#view").inputValue()) === "bob.web" &&
      (await exported.locator("#report").getAttribute("data-time")) === "18125"
  );
  await offline.close();
  check("no external requests", external.length === 0);
  check("no page errors", errors.length === 0);
  await writeFile(path.join(out, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`Verified ${report.checks.length} checks and ${report.captures.length} captures.`);
} catch (e) {
  if (browser)
    for (const context of browser.contexts())
      for (const page of context.pages()) {
        console.error((await page.locator("body").innerText()).slice(0, 6000));
        await page
          .screenshot({ path: path.join(out, "debug.png"), fullPage: true })
          .catch(() => {});
      }
  throw e;
} finally {
  await browser?.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  await rm(root, { recursive: true, force: true });
}
