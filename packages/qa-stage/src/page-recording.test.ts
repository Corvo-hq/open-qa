import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  replayEventSchema,
  replayIndexSchema,
  replayManifestSchema,
} from "@corvo/qa-engine/protocol";
import { ReplayWriter } from "./replay-writer";
import { EventLog } from "./event-log";
import { PageViews } from "./page-views";
import { PageRecording } from "./page-recording";
import { pageConfigSchema } from "./page-policy";
import { createStageClock } from "./stage-clock";
import { offlinePlayer } from "./replay-test-player";
import { startStageServer } from "./server";
import { TEST_TOKENS, TestStageClient } from "./test-stage-client";

let dir: string;
let pages: PageViews;
let recording: PageRecording;
let origin: string;
let log: EventLog;
const fixture = createServer((req, res) => {
  if (req.url === "/assets") {
    res.setHeader("content-type", "text/html");
    res.end(
      `<link rel="stylesheet" href="/css/main.css"><p id="font">Recorded font</p><img src="/img/base.svg" srcset="/img/large.svg 2x"><button>Move here</button>`
    );
    return;
  }
  if (req.url === "/css/main.css") {
    res.setHeader("content-type", "text/css");
    res.end(
      `@import './import.css'; @font-face{font-family:Fixture;src:url('../font.woff2')}body{background-image:url('../img/background.svg')}#font{font:24px Fixture}`
    );
    return;
  }
  if (req.url === "/css/import.css") {
    res.setHeader("content-type", "text/css");
    res.end("body{color:rgb(12, 34, 56)}");
    return;
  }
  if (req.url?.endsWith(".svg")) {
    res.setHeader("content-type", "image/svg+xml");
    res.end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>'
    );
    return;
  }
  if (req.url?.endsWith(".woff2")) {
    res.setHeader("content-type", "font/woff2");
    void readFile(new URL("./fixtures/replay/geist-latin.woff2", import.meta.url)).then((font) =>
      res.end(font)
    );
    return;
  }
  if (req.url === "/empty.css") {
    res.setHeader("content-type", "");
    res.end("body { color: red }");
    return;
  }
  if (req.url === "/style.css") {
    res.setHeader("content-type", "text/css");
    res.end("body { background: rgb(12, 34, 56); }");
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(
    `<link rel="stylesheet" href="/style.css"><button onclick="document.querySelector('output').textContent='changed'; console.warn('fixture warning'); throw new Error('fixture error')">Change</button><output>${req.url}</output><input><canvas></canvas><iframe src="http://localhost:1/missing"></iframe>`
  );
});
beforeEach(async () => {
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "page-recording-"));
  const clock = createStageClock();
  log = new EventLog(join(dir, "events.ndjson"), clock);
  recording = new PageRecording(dir, clock, ["stage-token-fixture"], [".private-fixture"]);
  pages = new PageViews(
    pageConfigSchema.parse({ target: "dev", allowedOrigins: [origin], timeoutMs: 5000 }),
    dir,
    ["alice"],
    undefined,
    recording
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await pages?.close();
  await recording?.close();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { recursive: true, force: true });
});
it("flushes successive signed snapshots while recording stays active", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: "all" }, context());
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", send);
  const captures: Map<string, Uint8Array>[] = [];
  for (const snapshot of ["first", "second"]) {
    const inventory = await recording.drivers.flushArtifacts(
      { destination: { type: "signed-urls", urls: {} } },
      context()
    );
    const urls = Object.fromEntries(
      inventory.artifacts.map((a) => [
        a.path,
        `https://storage.googleapis.com/fake-bucket/open-qa-runs/p/b/r/${snapshot}/${a.path}?signature=private`,
      ])
    );
    const start = send.mock.calls.length;
    await recording.drivers.flushArtifacts(
      { destination: { type: "signed-urls", urls, snapshot: inventory.snapshot } },
      context()
    );
    captures.push(
      new Map(
        send.mock.calls
          .slice(start)
          .map(([url, options]) => [
            String(url).split(`/${snapshot}/`)[1]!.split("?")[0]!,
            options!.body as Uint8Array,
          ])
      )
    );
    await pages
      .entry("alice.web")
      .page.evaluate(() => document.body.append(document.createTextNode("periodic update")));
  }
  expect(captures[0]!.has("manifest.json")).toBe(true);
  expect([...captures[0]!.keys()].some((p) => p.endsWith(".ndjson.gz"))).toBe(true);
  const first = JSON.parse(Buffer.from(captures[0]!.get("views/alice.web/index.json")!).toString());
  const second = JSON.parse(
    Buffer.from(captures[1]!.get("views/alice.web/index.json")!).toString()
  );
  expect(second.blocks.length).toBeGreaterThanOrEqual(first.blocks.length);
  await recording.drivers.recordStop({ views: "all" }, context());
});
it.each([false, true])(
  "keeps inventory bytes through recording changes and partial PUT retries (retry=%s)",
  async (retry) => {
    await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
    await recording.drivers.recordStart({ views: "all" }, context());
    const inventory = await recording.drivers.flushArtifacts(
      { destination: { type: "signed-urls", urls: {} } },
      context()
    );
    const snapshot = "snapshot" in inventory ? String(inventory.snapshot) : undefined;
    const urls = Object.fromEntries(
      inventory.artifacts.map((a) => [
        a.path,
        `https://storage.googleapis.com/fake-bucket/open-qa-runs/p/b/r/frozen/${a.path}?signature=private`,
      ])
    );
    const uploaded = new Map<string, Uint8Array>();
    let failAsset = retry;
    const send = vi.fn<typeof fetch>(async (url, options) => {
      const path = String(url).split("/frozen/")[1]!.split("?")[0]!;
      if (path === "assets/index.json" && failAsset) {
        failAsset = false;
        throw new Error("interrupted upload");
      }
      if (uploaded.has(path)) return new Response(null, { status: 412 });
      uploaded.set(path, new Uint8Array(options!.body as Uint8Array));
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", send);
    const request = {
      destination: { type: "signed-urls" as const, urls, ...(snapshot ? { snapshot } : {}) },
    };
    if (retry) {
      await expect(recording.drivers.flushArtifacts(request, context())).rejects.toThrow(
        "upload failed"
      );
      expect(uploaded.has("views/alice.web/index.json")).toBe(true);
    }
    await pages
      .entry("alice.web")
      .page.evaluate(() => document.body.append(document.createTextNode("later recording")));
    await recording.drivers.recordStop({ views: "all" }, context());
    const result = await recording.drivers.flushArtifacts(request, context());
    expect(result.artifacts).toEqual(inventory.artifacts);
    for (const artifact of result.artifacts)
      expect(uploaded.get(artifact.path)!.length).toBe(artifact.bytes);
    const index = JSON.parse(Buffer.from(uploaded.get("views/alice.web/index.json")!).toString());
    for (const block of index.blocks)
      expect(uploaded.has(`views/alice.web/${block.path}`)).toBe(true);
  }
);
function context() {
  return { emit: log.append.bind(log), signal: new AbortController().signal };
}
async function rows() {
  const index = replayIndexSchema.parse(
    JSON.parse(await readFile(join(dir, "views/alice.web/index.json"), "utf8"))
  );
  const events = [];
  for (const block of index.blocks)
    events.push(
      ...gunzipSync(await readFile(join(dir, "views/alice.web", block.path)))
        .toString()
        .trim()
        .split("\n")
        .map((line) => replayEventSchema.parse(JSON.parse(line)))
    );
  return { index, events };
}
it("records navigation, cursor paths, input and diagnostics without serializing browser credentials", async () => {
  await pages.open(
    {
      view: "alice.web",
      actor: "alice",
      type: "page",
      url: origin,
      storageState: {
        cookies: [
          {
            name: "session",
            value: "private-cookie-value",
            domain: "127.0.0.1",
            path: "/",
            expires: -1,
            httpOnly: false,
            secure: false,
            sameSite: "Lax",
          },
        ],
        origins: [{ origin, localStorage: [{ name: "session", value: "private-storage-value" }] }],
      },
    },
    context()
  );
  await recording.drivers.recordStart({ views: "all" }, context());
  const page = pages.entry("alice.web").page;
  await page.context().setExtraHTTPHeaders({
    Authorization: "Bearer fake-header-token",
    Cookie: "fake-header-cookie",
  });
  await page.mouse.move(10, 10);
  await page.mouse.move(200, 100, { steps: 8 });
  await page.evaluate(() => {
    const el = document.createElement("aside");
    el.className = "private-fixture";
    el.textContent = "blocked fixture text";
    document.body.append(el);
  });
  await page.locator("input").fill("visible fixture input");
  await page.getByRole("button").click();
  await page.evaluate(() => console.log(document.cookie, localStorage.getItem("session")));
  await page.waitForTimeout(250); // Allow the 100 ms browser batch to reach the stage.
  await page.goto(`${origin}/next`);
  await page.locator("input").fill("after navigation");
  await recording.drivers.recordStop({ views: "all" }, context());
  const { index, events } = await rows();
  expect(JSON.stringify(events)).not.toContain("blocked fixture text");
  expect(index.calibrations).toHaveLength(2);
  expect(events.filter((row) => row.event.type === 2).length).toBeGreaterThanOrEqual(2);
  expect(
    events.some((row) => JSON.stringify(row.event.data).includes("visible fixture input"))
  ).toBe(false);
  expect(
    events.some(
      (row) => row.event.type === 3 && JSON.stringify(row.event.data).includes('"source":1')
    )
  ).toBe(true);
  expect(
    events.some(
      (row) => row.event.type === 3 && JSON.stringify(row.event.data).includes('"source":2')
    )
  ).toBe(true);
  expect(
    events.every((row) => row.event.timestamp > 1700000000000 && row.t < row.event.timestamp)
  ).toBe(true);
  const manifest = replayManifestSchema.parse(
    JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))
  );
  expect(manifest.views[0]?.segments[0]?.missing).toEqual(
    expect.arrayContaining(["canvas", "cross-origin-iframe"])
  );
  // A late viewer can join at the navigation checkpoint without the first document.
  const checkpoint = index.checkpoints.find(
    (point) => point.meta.seq >= index.calibrations[1]!.seq
  )!;
  const replay = await offlinePlayer(
    dir,
    events.filter((row) => row.seq >= checkpoint.meta.seq).map((row) => row.event)
  );
  try {
    const frame = replay.page.frameLocator("iframe").first();
    expect(await frame.locator("output").textContent()).toBe("/next");
    expect(await frame.locator("input").inputValue()).toMatch(/^\*+$/);
    expect(replay.misses).toEqual([]);
  } finally {
    await replay.browser.close();
  }
  const diagnostics = log.after(0);
  expect(diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "console", text: "fixture warning" }),
      expect.objectContaining({ kind: "page_error", message: "fixture error" }),
      expect.objectContaining({ kind: "network", status: 200 }),
    ])
  );
  expect(JSON.stringify({ events, manifest, diagnostics })).not.toMatch(
    /private-cookie-value|private-storage-value|stage-token-fixture|fake-header-token|fake-header-cookie|"headers"|"Authorization"|"Cookie"/
  );
  expect(
    JSON.parse(await readFile(join(dir, "assets/index.json"), "utf8"))[`${origin}/style.css`]
  ).toMatchObject({ mime: "text/css" });
}, 20000);

it("keeps received events when a browser closes during a canceled operation and flushes only public artifacts", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: ["alice.web"] }, context());
  await pages.entry("alice.web").page.getByRole("button").click();
  await new Promise((resolve) => setTimeout(resolve, 250));
  await pages.entry("alice.web").browser.close();
  const cleanup = { ...context(), signal: AbortSignal.abort() };
  await recording.drivers.recordStop({ views: "all" }, cleanup);
  const out = join(dir, "../", `${dir.split("/").at(-1)}-out`);
  try {
    const result = await recording.drivers.flushArtifacts(
      { destination: { type: "directory", path: out } },
      cleanup
    );
    expect(result.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "manifest.json" }),
        expect.objectContaining({ path: "events.ndjson" }),
        expect.objectContaining({ path: "views/alice.web/index.json" }),
      ])
    );
    expect((await rows()).events.length).toBeGreaterThan(2);
    expect(await readFile(join(out, "views/alice.web/index.json"), "utf8")).toContain('"blocks"');
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 15000);

it("rebuilds CSS imports, relative images, srcset and dynamic fonts entirely from the exported cache", async () => {
  await pages.open(
    { view: "alice.web", actor: "alice", type: "page", url: `${origin}/assets` },
    context()
  );
  await recording.drivers.recordStart({ views: "all" }, context());
  const page = pages.entry("alice.web").page;
  await page.evaluate(async () => {
    const font = new FontFace("DynamicFixture", 'url("/dynamic.woff2")');
    document.fonts.add(await font.load());
    document.querySelector<HTMLElement>("#font")!.style.fontFamily = "DynamicFixture";
    await document.fonts.ready;
  });
  await page.mouse.move(10, 10);
  await page.mouse.move(200, 100, { steps: 8 });
  await page.getByRole("button").click();
  await page.waitForTimeout(600); // rrweb's mouse positions aggregate over 500 ms.
  await recording.drivers.recordStop({ views: "all" }, context());
  const { events, index } = await rows();
  const cache = JSON.parse(await readFile(join(dir, "assets/index.json"), "utf8"));
  for (const path of [
    "/css/main.css",
    "/css/import.css",
    "/img/base.svg",
    "/img/background.svg",
    "/font.woff2",
    "/dynamic.woff2",
  ])
    expect(cache[origin + path]).toBeDefined();
  const checkpoint = index.checkpoints[0]!;
  const replay = await offlinePlayer(
    dir,
    events.filter((row) => row.seq >= checkpoint.meta.seq).map((row) => row.event)
  );
  try {
    const frame = replay.page.frameLocator("iframe");
    await expect
      .poll(() =>
        frame
          .locator("img")
          .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)
      )
      .toBe(true);
    await expect
      .poll(() =>
        frame
          .locator("#font")
          .evaluate((node) => node.ownerDocument.fonts.check("24px DynamicFixture"))
      )
      .toBe(true);
    expect(await frame.locator("body").evaluate((node) => getComputedStyle(node).color)).toBe(
      "rgb(12, 34, 56)"
    );
    expect(await frame.locator("#font").evaluate((node) => getComputedStyle(node).fontFamily)).toBe(
      "DynamicFixture"
    );
    expect(replay.misses).toEqual([]);
    expect(replay.hits).toContain(`${origin}/img/base.svg`);
    expect(await replay.context.cookies()).toEqual([]);
    expect(await replay.page.locator(".replayer-mouse").count()).toBe(1);
    const positions = events
      .filter((row) => row.event.type === 3 && (row.event.data as { source?: number }).source === 1)
      .flatMap((row) => (row.event.data as { positions: unknown[] }).positions);
    expect(positions.length).toBeGreaterThan(2);
  } finally {
    await replay.browser.close();
  }
}, 20000);

it("wires recording and directory delivery through the real conductor HTTP API", async () => {
  const work = join(dir, "http"),
    destination = join(dir, "export");
  const stage = await startStageServer({
    host: "127.0.0.1",
    port: 0,
    dir: work,
    ...TEST_TOKENS,
    page: pageConfigSchema.parse({ target: "dev", allowedOrigins: [origin] }),
  });
  try {
    const client = new TestStageClient(stage.url, TEST_TOKENS.conductorToken);
    await client.openView({ view: "alice.web", actor: "alice", type: "page", url: origin });
    expect(await client.recordStart({ views: "all" })).toMatchObject({
      format: "rrweb",
      recordings: [{ index: "views/alice.web/index.json" }],
    });
    await client.recordStop({ views: "all" });
    expect(
      (
        await client.flushArtifacts({ destination: { type: "directory", path: destination } })
      ).artifacts.map((file) => file.path)
    ).toContain("manifest.json");
    expect(stage.log.after(0).map((event) => event.kind)).toEqual(
      expect.arrayContaining(["record_started", "record_stopped"])
    );
  } finally {
    await stage.close();
  }
}, 20000);

it.each(["e", "0", "true"])(
  "keeps replay and diagnostic structure valid with storage value %s",
  async (value) => {
    await pages.open(
      {
        view: "alice.web",
        actor: "alice",
        type: "page",
        url: origin,
        storageState: {
          cookies: [
            {
              name: "preference",
              value,
              domain: "127.0.0.1",
              path: "/",
              expires: -1,
              httpOnly: false,
              secure: false,
              sameSite: "Lax",
            },
          ],
          origins: [{ origin, localStorage: [{ name: "preference", value }] }],
        },
      },
      context()
    );
    await recording.drivers.recordStart({ views: "all" }, context());
    await pages.entry("alice.web").page.evaluate(() => console.log("structure preserved"));
    await recording.drivers.recordStop({ views: "all" }, context());
    const { events } = await rows();
    expect(events.some((row) => row.event.type === 2)).toBe(true);
    expect(JSON.stringify(events)).toContain('"tagName":"html"');
    expect(log.after(0)).toContainEqual(
      expect.objectContaining({ kind: "network", url: origin + "/" })
    );
    expect(log.after(0)).toContainEqual(
      expect.objectContaining({ kind: "console", text: "structure preserved" })
    );
  }
);
it("normalizes an empty resource MIME and still stops, exports and closes", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: "all" }, context());
  await pages.entry("alice.web").page.evaluate(async () => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/empty.css";
    await new Promise<void>((resolve) => {
      link.onload = () => resolve();
      link.onerror = () => resolve();
      document.head.append(link);
    });
  });
  await recording.drivers.recordStop({ views: "all" }, context());
  const cache = JSON.parse(await readFile(join(dir, "assets/index.json"), "utf8"));
  expect(cache[origin + "/empty.css"].mime).toBe("application/octet-stream");
  expect(
    (
      await recording.drivers.flushArtifacts(
        { destination: { type: "directory", path: dir } },
        context()
      )
    ).artifacts.some((item) => item.path.endsWith(".gz"))
  ).toBe(true);
  await recording.close();
});
it("exports saved blocks after one recorder failure and records a safe warning", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: "all" }, context());
  const cause = new Error("injected writer failure stage-token-fixture");
  const logger = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(ReplayWriter.prototype, "append").mockImplementationOnce(() => {
    throw cause;
  });
  await pages.entry("alice.web").page.locator("input").fill("failure trigger");
  await expect
    .poll(() => logger.mock.calls.flat().join(" "))
    .toContain("injected writer failure ***");
  const initial = await rows();
  const accepted = await pages.entry("alice.web").page.evaluate(async (document) => {
    const sink = (window as unknown as Record<string, (message: unknown) => Promise<unknown>>)[
      Object.keys(window).find((key) => key.startsWith("__openQaReplaySink_"))!
    ]!;
    return sink({
      kind: "events",
      document,
      events: [{ type: 3, timestamp: Date.now(), data: { text: "after writer recovery" } }],
    });
  }, initial.index.calibrations[0]!.document);
  expect(accepted).toBe(true);
  await recording.drivers.recordStop({ views: "all" }, context());
  const out = join(dir, "../", `${dir.split("/").at(-1)}-salvaged`);
  try {
    const result = await recording.drivers.flushArtifacts(
      { destination: { type: "directory", path: out } },
      context()
    );
    expect(result.artifacts.some((item) => item.path.endsWith(".gz"))).toBe(true);
    const manifest = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
    expect(manifest.warnings).toContain("Replay recording error");
    expect(manifest.views[0].segments[0].missing).toContain("recording-failed");
    expect((await rows()).events.some((row) => row.event.type === 2)).toBe(true);
    expect(
      (await rows()).events.some((row) =>
        JSON.stringify(row.event).includes("after writer recovery")
      )
    ).toBe(true);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
it("bounds hostile document floods and stops accepting data after the budget is exhausted", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: "all" }, context());
  const accepted = await pages.entry("alice.web").page.evaluate(async () => {
    const sink = (window as unknown as Record<string, (message: unknown) => Promise<unknown>>)[
      Object.keys(window).find((key) => key.startsWith("__openQaReplaySink_"))!
    ]!;
    let accepted = 0;
    for (let i = 0; i < 300; i++)
      if (await sink({ kind: "begin", browserTime: Date.now() })) accepted++;
    return accepted;
  });
  expect(accepted).toBeLessThanOrEqual(4);
  await recording.drivers.recordStop({ views: "all" }, context());
  await recording.drivers.flushArtifacts(
    { destination: { type: "directory", path: dir } },
    context()
  );
  const manifest = replayManifestSchema.parse(
    JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))
  );
  expect(manifest.views[0]!.segments.length).toBeLessThanOrEqual(4);
  expect(manifest.views[0]!.segments.at(-1)!.missing).toContain("resource-limit");
  const { index } = await rows();
  expect(index.calibrations.length).toBeLessThanOrEqual(4);
  expect(index.blocks.length).toBeLessThanOrEqual(4);
  expect(log.after(0)).toContainEqual(
    expect.objectContaining({
      kind: "console",
      by: "system",
      text: "Replay resource limit reached; recording stopped",
    })
  );
});
it("drops an oversized message without permanently stopping the view", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: "all" }, context());
  const initial = await rows();
  const accepted = await pages.entry("alice.web").page.evaluate(async (document) => {
    const sink = (window as unknown as Record<string, (message: unknown) => Promise<unknown>>)[
      Object.keys(window).find((key) => key.startsWith("__openQaReplaySink_"))!
    ]!;
    const oversized = await sink({
      kind: "events",
      document,
      events: [{ type: 2, timestamp: Date.now(), data: { text: "X".repeat(11 * 1024 * 1024) } }],
    });
    const tail = await sink({
      kind: "events",
      document,
      events: [{ type: 3, timestamp: Date.now(), data: { text: "after oversized message" } }],
    });
    return [oversized, tail];
  }, initial.index.calibrations[0]!.document);
  expect(accepted).toEqual([false, true]);
  await recording.drivers.recordStop({ views: "all" }, context());
  const { events } = await rows();
  expect(events.some((row) => JSON.stringify(row.event).includes("after oversized message"))).toBe(
    true
  );
  expect(events.every((row) => JSON.stringify(row).length < 1024 * 1024)).toBe(true);
  await recording.drivers.recordStart({ views: "all" }, context());
  await recording.drivers.recordStop({ views: "all" }, context());
});
it("does not emit a recording stop when the page closes during start", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  const page = pages.entry("alice.web").page;
  vi.spyOn(page, "evaluate").mockImplementationOnce(async () => {
    await page.close();
    throw new Error("Page closed during start");
  });
  await expect(
    recording.drivers.recordStart({ views: ["alice.web"] }, context())
  ).rejects.toMatchObject({
    code: "record_start_failed",
  });
  expect(
    log.after(0).filter((e) => e.kind === "record_started" || e.kind === "record_stopped")
  ).toEqual([]);
  await expect(
    recording.drivers.recordStop({ views: ["alice.web"] }, context())
  ).rejects.toMatchObject({
    code: "not_recording",
  });
});

it("keeps the browser usable after a recording start deadline", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  const page = pages.entry("alice.web").page;
  const evaluate = vi
    .spyOn(page, "evaluate")
    .mockImplementationOnce(() => new Promise<never>(() => {}));
  await expect(recording.drivers.recordStart({ views: "all" }, context())).rejects.toMatchObject({
    code: "record_start_failed",
    cause: expect.any(Error),
  });
  evaluate.mockRestore();
  expect(pages.entry("alice.web").browser.isConnected()).toBe(true);
  expect(await page.locator("button").count()).toBe(1);
}, 10000);

it("marks late batches on their original document and ignores inherited iframe origins", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: "all" }, context());
  const initial = replayIndexSchema.parse(
    JSON.parse(await readFile(join(dir, "views/alice.web/index.json"), "utf8"))
  );
  await pages.entry("alice.web").page.evaluate(async (oldDocument) => {
    const sink = (window as unknown as Record<string, (message: unknown) => Promise<unknown>>)[
      Object.keys(window).find((key) => key.startsWith("__openQaReplaySink_"))!
    ]!;
    const document = await sink({
      kind: "begin",
      browserTime: Date.now(),
      url: "https://document.example/previous",
    });
    await sink({ kind: "events", document: oldDocument, events: [] });
    await sink({
      kind: "events",
      document,
      events: [
        {
          type: 2,
          timestamp: Date.now(),
          data: {
            nodes: [
              { tagName: "iframe", attributes: { src: "about:blank" } },
              { tagName: "iframe", attributes: { srcdoc: "", src: "https://other.example/" } },
              { tagName: "iframe", attributes: { src: "https://document.example/same-origin" } },
            ],
          },
        },
      ],
    });
  }, initial.calibrations[0]!.document);
  await recording.drivers.recordStop({ views: "all" }, context());
  const manifest = replayManifestSchema.parse(
    JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))
  );
  expect(manifest.views[0]!.segments[0]!.missing).toContain("unflushed-tail");
  expect(manifest.views[0]!.segments[1]!.missing).toEqual([]);
});
it("drops a single oversized event while retaining subsequent valid events", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  await recording.drivers.recordStart({ views: "all" }, context());
  const initial = replayIndexSchema.parse(
    JSON.parse(await readFile(join(dir, "views/alice.web/index.json"), "utf8"))
  );
  const accepted = await pages.entry("alice.web").page.evaluate(async (document) => {
    const sink = (window as unknown as Record<string, (message: unknown) => Promise<unknown>>)[
      Object.keys(window).find((key) => key.startsWith("__openQaReplaySink_"))!
    ]!;
    return sink({
      kind: "events",
      document,
      events: [
        { type: 3, timestamp: Date.now(), data: { text: "X".repeat(2 * 1024 * 1024) } },
        { type: 3, timestamp: Date.now(), data: { text: "valid tail" } },
      ],
    });
  }, initial.calibrations[0]!.document);
  expect(accepted).toBe(true);
  await recording.drivers.recordStop({ views: "all" }, context());
  const { events } = await rows();
  expect(events.some((row) => JSON.stringify(row.event).includes("valid tail"))).toBe(true);
  expect(events.every((row) => JSON.stringify(row.event).length < 1024 * 1024)).toBe(true);
});

it("starts recording after a transient diagnostic failure before recordStart", async () => {
  const emit = vi.fn(context().emit);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await pages.open(
    { view: "alice.web", actor: "alice", type: "page", url: origin },
    { ...context(), emit }
  );
  emit.mockImplementation((event) => {
    if (event.kind === "console" && event.text === "before recording")
      throw new Error("Transient diagnostic write failure");
    return context().emit(event);
  });
  await pages.entry("alice.web").page.evaluate(() => console.log("before recording"));
  await expect
    .poll(() =>
      emit.mock.calls.some(
        ([event]) => event.kind === "console" && event.text === "before recording"
      )
    )
    .toBe(true);
  await recording.drivers.recordStart({ views: "all" }, context());
  await recording.drivers.recordStop({ views: "all" }, context());
  expect((await rows()).events.some((row) => row.event.type === 2)).toBe(true);
  const result = await recording.drivers.flushArtifacts(
    { destination: { type: "directory", path: dir } },
    context()
  );
  expect(result.artifacts.some((artifact) => artifact.path.endsWith(".gz"))).toBe(true);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  expect(manifest.warnings).toContain("Replay recording error");
});

it.each(["ENOSPC", "/home/private/not-an-error-code"])(
  "keeps host paths out of exported warnings for code %s while preserving the local cause",
  async (code) => {
    await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
    await recording.drivers.recordStart({ views: "all" }, context());
    await recording.drivers.recordStop({ views: "all" }, context());
    const cause = Object.assign(
      new Error("write failed at /home/private/run/blocks.gz stage-token-fixture"),
      { code }
    );
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ReplayWriter.prototype, "flush").mockImplementationOnce(() => {
      throw cause;
    });
    await expect(
      recording.drivers.flushArtifacts({ destination: { type: "directory", path: dir } }, context())
    ).rejects.toMatchObject({ code: "recording_failed", cause });
    await recording.drivers.flushArtifacts(
      { destination: { type: "directory", path: dir } },
      context()
    );
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
    expect(manifest.warnings).toContain(
      code === "ENOSPC" ? "Replay recording error (ENOSPC)" : "Replay recording error"
    );
    expect(JSON.stringify(manifest.warnings)).not.toContain("/home/");
    expect(JSON.stringify(manifest.warnings)).not.toContain("write failed");
    expect(logger.mock.calls.flat().join(" ")).toContain("/home/private/run/blocks.gz");
    expect(logger.mock.calls.flat().join(" ")).not.toContain("stage-token-fixture");
  }
);

it("records a real large FullSnapshot and resumes after dropping a snapshot over its higher limit", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  const page = pages.entry("alice.web").page;
  await page.evaluate(() =>
    document.body.append(document.createTextNode("A".repeat(2 * 1024 * 1024)))
  );
  await recording.drivers.recordStart({ views: "all" }, context());
  const initial = await rows();
  const accepted = await page.evaluate(async (document) => {
    const sink = (window as unknown as Record<string, (message: unknown) => Promise<unknown>>)[
      Object.keys(window).find((key) => key.startsWith("__openQaReplaySink_"))!
    ]!;
    await sink({
      kind: "events",
      document,
      events: [
        {
          type: 3,
          timestamp: Date.now(),
          data: { text: "oversized increment " + "Y".repeat(2 * 1024 * 1024) },
        },
      ],
    });
    return sink({
      kind: "events",
      document,
      events: [
        { type: 2, timestamp: Date.now(), data: { text: "X".repeat(9 * 1024 * 1024) } },
        { type: 3, timestamp: Date.now(), data: { text: "after oversized snapshot" } },
      ],
    });
  }, initial.index.calibrations[0]!.document);
  expect(accepted).toBe(true);
  await recording.drivers.recordStop({ views: "all" }, context());
  const { index, events } = await rows();
  expect(
    events.some(
      (row) => row.event.type === 2 && Buffer.byteLength(JSON.stringify(row.event)) > 1024 * 1024
    )
  ).toBe(true);
  expect(events.some((row) => JSON.stringify(row.event).includes("after oversized snapshot"))).toBe(
    true
  );
  expect(events.some((row) => JSON.stringify(row.event).includes("oversized increment"))).toBe(
    false
  );
  expect(
    events.every((row) => Buffer.byteLength(JSON.stringify(row.event)) <= 8 * 1024 * 1024)
  ).toBe(true);
  expect(index.checkpoints.length).toBeGreaterThan(0);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  expect(manifest.views[0].segments[0].missing).toContain("resource-limit");
  await recording.drivers.recordStart({ views: "all" }, context());
  await recording.drivers.recordStop({ views: "all" }, context());
}, 15000);

it("refreshes secrets after a warmed state and bounds a console burst without using stale cached secrets", async () => {
  await pages.open({ view: "alice.web", actor: "alice", type: "page", url: origin }, context());
  const { page, context: browser } = pages.entry("alice.web");
  await recording.drivers.recordStart({ views: "all" }, context());
  await recording.drivers.setStep(
    { actor: "alice", step: "console-burst", level: "hybrid" },
    context()
  );
  const storageState = browser.storageState.bind(browser);
  let release: ((state: Awaited<ReturnType<typeof storageState>>) => void) | undefined;
  const state = vi.spyOn(browser, "storageState").mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  try {
    await page.evaluate(() => {
      localStorage.setItem("fresh", "newly-rotated-private-value");
      for (let i = 0; i < 65; i++) console.error(`burst ${i} newly-rotated-private-value`);
    });
    await expect
      .poll(
        () =>
          log.after(0).filter((event) => event.kind === "console" && event.step === "console-burst")
            .length
      )
      .toBe(1);
    expect(state).toHaveBeenCalledTimes(1);
    expect(log.after(0)).toContainEqual(
      expect.objectContaining({
        kind: "console",
        step: "console-burst",
        text: "Diagnostic content omitted: browser state unavailable or message too long",
      })
    );
    release!(await storageState());
    await recording.drivers.recordStop({ views: "all" }, context());
    const events = log
      .after(0)
      .filter((event) => event.kind === "console" && event.step === "console-burst");
    expect(events).toHaveLength(65);
    expect(
      events.filter((event) => event.kind === "console" && event.text.startsWith("burst "))
    ).toHaveLength(64);
    expect(JSON.stringify(events)).not.toContain("newly-rotated-private-value");
    expect(events.every((event) => event.actor === "alice")).toBe(true);
  } finally {
    release?.(await storageState());
  }
});
