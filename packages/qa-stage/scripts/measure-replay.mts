import { mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { startFixture } from "../../../experiments/qa-p0/replay/fixture.mts";
import { PageViews } from "../src/page-views.ts";
import { PageRecording } from "../src/page-recording.ts";
import { pageConfigSchema } from "../src/page-policy.ts";
import { EventLog } from "../src/event-log.ts";
import { createStageClock } from "../src/stage-clock.ts";
import { chromium } from "playwright";
// Opt-in acceptance benchmark; never part of the stage recording runtime.
// Uses the P0 fixture and its system DejaVu font. Artifacts remain under /tmp.
const dir = await mkdtemp(join(tmpdir(), "open-qa-replay-benchmark-"));
console.log("Artifacts: " + resolve(dir));
const fixture = await startFixture();
const clock = createStageClock();
const log = new EventLog(join(dir, "events.ndjson"), clock);
const recording = new PageRecording(dir, clock);
const pages = new PageViews(
  pageConfigSchema.parse({ target: "dev", allowedOrigins: [fixture.url] }),
  dir,
  ["alice"],
  undefined,
  recording
);
const ctx = { emit: log.append.bind(log), signal: new AbortController().signal };
const videoBrowser = await chromium.launch();
const videoContext = await videoBrowser.newContext({
  viewport: { width: 1568, height: 980 },
  recordVideo: { dir: join(dir, "baseline"), size: { width: 1568, height: 980 } },
});
const video = await videoContext.newPage();
try {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: fixture.url }, ctx);
  await video.goto(fixture.url);
  await recording.drivers.recordStart({ views: "all" }, ctx);
  const page = pages.entry("alice.web").page;
  const start = performance.now();
  for (let i = 0; i < 36; i++) {
    for (const target of [page, video]) {
      await target.locator("#input").fill("message " + i);
      await target.mouse.move(10, 10);
      await target.mouse.move(450, 230, { steps: 8 });
      await target.locator("#button").click();
      await target.evaluate(() => scrollTo(0, document.body.scrollHeight));
      await target.evaluate(() => scrollTo(0, 0));
    }
    await new Promise((r) =>
      setTimeout(r, Math.max(0, start + (i + 1) * 5000 - performance.now()))
    );
  }
  await recording.drivers.recordStop({ views: "all" }, ctx);
  await videoContext.close();
  const files = async (path: string): Promise<number> => {
    let total = 0;
    for (const item of await readdir(path, { withFileTypes: true }))
      total += item.isDirectory()
        ? await files(join(path, item.name))
        : (await stat(join(path, item.name))).size;
    return total;
  };
  const replayBytes =
    (await files(join(dir, "views"))) +
    (await files(join(dir, "assets"))) +
    (await stat(join(dir, "manifest.json"))).size;
  const webmBytes = await files(join(dir, "baseline"));
  const result = {
    seconds: 180,
    viewport: { width: 1568, height: 980 },
    actions: 36,
    replayBytes,
    webmBytes,
    ratio: replayBytes / webmBytes,
  };
  await writeFile(join(dir, "result.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await pages.close();
  await recording.close();
  await videoBrowser.close();
  await fixture.close();
}
