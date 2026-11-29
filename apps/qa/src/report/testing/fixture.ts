import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type {
  ReplayIndex,
  ReplayManifest,
  RrwebEvent,
  RunEvent,
  JsonObject,
} from "@corvo/qa-engine/protocol";
import { fixtureEvents } from "./fixture-events";

export async function reportFixture(directory: string, checkpoints = 1, resourcePadding = 0) {
  const stage = join(directory, "stage");
  await mkdir(join(stage, "views/web"), { recursive: true });
  await mkdir(join(stage, "assets"), { recursive: true });
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const resources: [string, string, string | Buffer][] = [
    [
      "https://example.test/font.woff2",
      "font/woff2",
      await readFile(new URL("./fixtures/geist-latin.woff2", import.meta.url)),
    ],
    [
      "https://example.test/app.css",
      "text/css",
      '@import "./theme.css"; body{margin:0;padding:40px;background:#f1f4f9;font-family:system-ui;color:#243248} h1{font-size:32px} .grid-cols-\\[56px_1fr\\]{display:grid;grid-template-columns:56px 1fr} @media(min-width:768px){.md\\:hidden{display:none}} #status{margin:28px 0;padding:22px;background:white;border:1px solid #dbe2ed;border-radius:10px;font-size:22px} img{width:32px}',
    ],
    [
      "https://example.test/theme.css",
      "text/css",
      '@font-face{font-family:ReportFixture;src:url("./font.woff2")} h1{color:rgb(45,65,140);font-family:ReportFixture} p{font-family:DynamicFixture} body{background-image:url("./mark.svg");background-repeat:no-repeat;background-position:95% 30px}',
    ],
    [
      "https://example.test/mark.svg",
      "image/svg+xml",
      "<!--" +
        "x".repeat(resourcePadding) +
        '--><svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="8" fill="#4556db"/></svg>',
    ],
  ];
  const assets: Record<string, { hash: string; mime: string; bytes: number }> = {};
  for (const [url, mime, content] of resources) {
    const bytes = Buffer.from(content);
    const digest = hash(bytes);
    assets[url] = { hash: digest, mime, bytes: bytes.length };
    await writeFile(join(stage, "assets", digest), bytes);
  }
  await writeFile(join(stage, "assets/index.json"), JSON.stringify(assets));
  const text = (id: number, textContent: string) => ({ id, type: 3, textContent });
  const element = (
    id: number,
    tagName: string,
    attributes: Record<string, string>,
    childNodes: JsonObject[] = []
  ) => ({ id, type: 2, tagName, attributes, childNodes });
  const replayEvents: RrwebEvent[] = [
    {
      type: 4,
      timestamp: 100000,
      data: { href: "https://example.test/shop", width: 1000, height: 560 },
    },
    {
      type: 2,
      timestamp: 100010,
      data: {
        initialOffset: { top: 0, left: 0 },
        node: {
          type: 0,
          id: 1,
          childNodes: [
            element(2, "html", {}, [
              element(3, "head", {}, [
                element(4, "link", { rel: "stylesheet", href: "https://example.test/app.css" }),
              ]),
              element(5, "body", {}, [
                element(6, "h1", {}, [text(7, "Synthetic workshop / Checkout")]),
                element(8, "p", {}, [text(9, "Complete your order")]),
                element(10, "div", { id: "status", class: "grid-cols-[56px_1fr]" }, [
                  text(11, "Ready to place order"),
                ]),
                element(12, "img", { src: "https://example.test/mark.svg", class: "md:hidden" }),
                element(13, "script", { src: "https://untrusted.test/script.js" }, [
                  text(14, "window.pwned=true"),
                ]),
              ]),
            ]),
          ],
        },
      },
    },
    {
      type: 3,
      timestamp: 100020,
      data: {
        source: 10,
        family: "DynamicFixture",
        fontSource: 'url("https://example.test/font.woff2")',
        buffer: false,
        descriptors: {},
      },
    },
    {
      type: 3,
      timestamp: 100100,
      data: { source: 1, positions: [{ x: 150, y: 240, id: 10, timeOffset: 0 }] },
    },
    {
      type: 3,
      timestamp: 100900,
      data: {
        source: 0,
        texts: [{ id: 11, value: "Checkout unavailable — please try again" }],
        attributes: [
          {
            id: 10,
            attributes: {
              style: {
                "background-image": ['url("https://example.test/mark.svg")', "important"],
                "background-repeat": "no-repeat",
                "background-position": "right 16px center",
              },
            },
          },
          {
            id: 8,
            attributes: { style: { "background-image": 'url("https://uncached.test/mut.png")' } },
          },
        ],
        removes: [],
        adds: [],
      },
    },
    {
      type: 3,
      timestamp: 100950,
      data: {
        source: 0,
        texts: [{ id: 11, value: "Later page state" }],
        attributes: [],
        removes: [],
        adds: [],
      },
    },
  ];
  const index: ReplayIndex = {
    schemaVersion: 1,
    view: "web",
    calibrations: [{ document: "doc", seq: 1, browserTime: 100000, t: 100 }],
    checkpoints: [],
    blocks: [],
  };
  let seq = 0;
  const chunks = Array.from({ length: checkpoints }, (_, i) =>
    [replayEvents.slice(0, 3), replayEvents.slice(3)].map((events) =>
      events.map((event) => ({ ...event, timestamp: event.timestamp + i * 10000 }))
    )
  ).flat();
  for (const entries of chunks) {
    const rows = entries.map((event) => ({
      seq: ++seq,
      t: event.timestamp - 100000 + 100,
      view: "web",
      event,
    }));
    const raw = Buffer.from(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const bytes = gzipSync(raw);
    const path = `${String(index.blocks.length + 1).padStart(6, "0")}.ndjson.gz`;
    await writeFile(join(stage, "views/web", path), bytes);
    if (entries[0].type === 4)
      index.checkpoints.push({
        meta: { block: path, seq: rows[0].seq },
        snapshot: { block: path, seq: rows[1].seq },
      });
    index.blocks.push({
      path,
      bytes: bytes.length,
      rawBytes: raw.length,
      sha256: hash(bytes),
      seq: { first: rows[0].seq, last: rows.at(-1)!.seq },
      t: { first: rows[0].t, last: rows.at(-1)!.t },
      timestamp: { first: entries[0].timestamp, last: entries.at(-1)!.timestamp },
      checkpoint: index.checkpoints.at(-1)!,
    });
  }
  await writeFile(join(stage, "views/web/index.json"), JSON.stringify(index));
  const manifest: ReplayManifest = {
    schemaVersion: 1,
    format: "rrweb",
    recorder: { name: "@rrweb/record", version: "2.1.7" },
    player: { name: "@rrweb/replay", version: "2.1.7" },
    assets: "assets/index.json",
    views: [
      {
        view: "web",
        index: "views/web/index.json",
        browser: "chromium",
        viewport: { width: 1000, height: 560 },
        segments: [{ document: "doc", firstSeq: 1, lastSeq: seq, missing: [] }],
      },
    ],
    warnings: [],
  };
  await writeFile(join(stage, "manifest.json"), JSON.stringify(manifest));
  const anchor: RunEvent = {
    kind: "record_started",
    by: "conductor",
    seq: 1,
    t: 100,
    format: "rrweb",
    view: "web",
    index: "views/web/index.json",
  };
  await writeFile(join(stage, "events.ndjson"), JSON.stringify(anchor) + "\n");
  const events = [fixtureEvents[0], { ...anchor, t: 400 }, ...fixtureEvents.slice(1)].map(
    (event, i) => ({ ...event, seq: i + 1 })
  );
  events.at(-1)!.t += (checkpoints - 1) * 10000;
  Object.assign(events[0], { runtime: "claude-code", modelAccess: "login" });
  await writeFile(
    join(directory, "events.ndjson"),
    events.map((event) => JSON.stringify(event)).join("\n") + "\n"
  );
  await writeFile(
    join(stage, "private-config.json"),
    JSON.stringify({
      token: "NEVER_EMBED_PRIVATE_TOKEN",
      storageState: "NEVER_EMBED_STORAGE",
      cookie: "NEVER_EMBED_COOKIE",
    })
  );
}
