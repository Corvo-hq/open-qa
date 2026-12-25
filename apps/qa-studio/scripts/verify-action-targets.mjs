import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { frameHtml } from "../src/replay-frame.ts";
import { buildReplay } from "./replay-runtime.mjs";

const app = path.resolve(import.meta.dirname, "..");
await buildReplay(app);
const runtime = path.join(app, "public/replay-runtime/replay-runtime");
const nonce = "11111111-1111-1111-1111-111111111111";
const srcdoc = frameHtml(
  await readFile(runtime + ".js", "utf8"),
  await readFile(runtime + ".css", "utf8"),
  nonce
);
// All times and coordinates below are on the recorded clock / viewport.
function fixture(lead, replace, clickId) {
  const button = (id, width, top) => ({
    type: 2,
    id,
    tagName: "button",
    attributes: { style: `position:absolute;left:400px;top:${top}px;width:${width}px;height:40px` },
    childNodes: [],
  });
  const body = {
    type: 2,
    id: 3,
    tagName: "body",
    attributes: { style: "position:relative;margin:0;height:2400px" },
    childNodes: replace ? [button(5, 120, 400)] : [button(4, 900, 400), button(5, 80, 1000)],
  };
  const doc = {
    type: 0,
    id: 1,
    childNodes: [
      {
        type: 2,
        id: 2,
        tagName: "html",
        attributes: {},
        childNodes: [{ type: 2, id: 9, tagName: "head", attributes: {}, childNodes: [] }, body],
      },
    ],
  };
  const viewport = { width: 1400, height: 850 };
  const events = snapshot(doc, viewport);
  const incremental = (timestamp, data) => events.push({ type: 3, timestamp, data });
  const mutation = (t, fields) =>
    incremental(t, { source: 0, adds: [], removes: [], texts: [], attributes: [], ...fields });
  const phase = (t, name) =>
    mutation(t, { attributes: [{ id: 3, attributes: { ["data-phase-" + name]: "yes" } }] });
  if (replace) {
    mutation(850, {
      removes: [{ parentId: 3, id: 5 }],
      adds: [{ parentId: 3, nextId: null, node: button(6, 80, 400) }],
    });
    phase(900, "replaced");
  } else incremental(1000 - lead, { source: 3, id: 1, x: 0, y: 600 });
  if (clickId !== undefined) incremental(1000, { source: 2, type: 2, id: clickId, x: 420, y: 420 });
  phase(1260, "clicked");
  if (replace) {
    mutation(1450, { removes: [{ parentId: 3, id: 6 }] });
    phase(1500, "removed");
    phase(1900, "expired");
  }
  phase(2100, "end");
  return replay(viewport, events);
}

function snapshot(doc, viewport) {
  return [
    { type: 4, timestamp: 0, data: { ...viewport, href: "about:blank" } },
    { type: 2, timestamp: 1, data: { node: doc, initialOffset: { top: 0, left: 0 } } },
  ];
}

function replay(viewport, events) {
  return {
    viewport,
    offset: 0,
    index: {
      view: "web",
      calibrations: [],
      blocks: [{ path: "b" }],
      checkpoints: [{ meta: { seq: 1, block: "b" }, snapshot: { seq: 2, block: "b" } }],
    },
    blocks: {
      b: events.map((event, i) => ({ view: "web", t: event.timestamp, seq: i + 1, event })),
    },
    actions: [
      {
        seq: 1,
        view: "web",
        kind: "click",
        tool: "web_click",
        label: "Click Delete",
        name: "Delete",
        role: "button",
        point: { x: 420, y: 420 },
        start: 700,
        end: 1060,
      },
    ],
  };
}

const node = (id, tagName, attributes, childNodes = []) => ({
  type: 2,
  id,
  tagName,
  attributes,
  childNodes,
});

async function labelCases(page, send) {
  const viewport = { width: 1280, height: 800 };
  for (const [type, nested, style, span] of [
    ["checkbox", true, "display:none", false],
    ["checkbox", true, "width:1px;height:1px;opacity:0", false],
    ["radio", false, "width:1px;height:1px;opacity:0", false],
    ["checkbox", true, "display:none", true],
    ["radio", false, "width:20px;height:20px", false],
    ["checkbox", true, "width:20px;height:20px", false],
  ]) {
    const input = node(6, "input", {
      type,
      id: "control",
      style: "position:absolute;top:0;left:0;" + style,
    });
    const label = node(
      5,
      "label",
      {
        for: "control",
        style: "position:absolute;left:340px;top:405px;width:160px;height:30px",
      },
      [
        span
          ? node(8, "span", {}, [{ type: 3, id: 7, textContent: "Enable alerts" }])
          : { type: 3, id: 7, textContent: "Enable alerts" },
      ]
    );
    const body = node(4, "body", {}, [label]);
    if (nested) label.childNodes.push(input);
    else body.childNodes.push(input);
    const events = snapshot(
      { type: 0, id: 1, childNodes: [node(2, "html", {}, [node(3, "head", {}), body])] },
      viewport
    );
    // Chromium forwards a label click to its control after the label's handlers.
    for (const delay of [0, 1, 3, 30]) {
      const clicks = [...events];
      for (const [timestamp, id] of [
        [1000, span ? 8 : label.id],
        [1000 + delay, input.id],
      ])
        clicks.push({
          type: 3,
          timestamp,
          data: { source: 2, type: 2, id, x: 420, y: 420 },
        });
      const view = replay(viewport, clicks);
      Object.assign(view.actions[0], {
        end: 1200,
        role: type,
        name: "Enable alerts",
        label: "Click Enable alerts",
      });
      await send({ kind: "load", view, resources: { b: {} }, t: 1250, playing: false, speed: 1 });
      const actual = await page.evaluate(() => {
        const box = window.lastHighlight;
        const camera = window.lastCamera;
        return [box && [box.x, box.y, box.width, box.height], [camera.x, camera.y, camera.scale]];
      });
      assert.deepEqual(
        actual,
        [
          [340, 405, 160, 30],
          [420, 420, 2],
        ],
        JSON.stringify({ type, nested, style, span, delay })
      );
    }
  }
}

async function layoutCases(page, send) {
  const viewport = { width: 1280, height: 800 };
  const results = [];
  for (const kind of [
    "role",
    "tabindex",
    "oversized target",
    "type",
    "click without id",
    "click with id",
  ]) {
    const wrapper = kind === "role" || kind === "tabindex" || kind === "oversized target";
    const head = node(3, "head", {});
    const body = node(4, "body", { style: "margin:0" });
    if (wrapper) {
      const heading = node(6, "h2", {
        style: "position:absolute;left:400px;top:400px;margin:0;width:200px;height:40px",
      });
      body.childNodes.push(
        node(
          5,
          "div",
          {
            ...(kind === "tabindex" ? { tabindex: "-1" } : { role: "main" }),
            style: "width:1280px;height:900px",
          },
          [
            kind === "oversized target"
              ? node(7, "button", {
                  style: "position:absolute;left:400px;top:400px;width:80px;height:40px",
                })
              : heading,
          ]
        )
      );
    } else {
      head.childNodes.push(node(8, "link", { rel: "stylesheet", href: "open-qa-asset:0" }));
      body.childNodes.push(
        node(5, "button", {
          id: "neighbor",
          style: "position:absolute;left:400px;top:400px;width:120px;height:40px",
        }),
        node(6, kind === "type" ? "input" : "button", {
          id: "target",
          style:
            "box-sizing:border-box;position:absolute;left:400px;top:600px;width:80px;height:40px",
        })
      );
    }
    const events = snapshot(
      { type: 0, id: 1, childNodes: [node(2, "html", {}, [head, body])] },
      viewport
    );
    if (wrapper || kind === "click with id")
      events.push({
        type: 3,
        timestamp: 1000,
        data: { source: 2, type: 2, id: kind === "oversized target" ? 5 : 6, x: 420, y: 420 },
      });
    const view = replay(viewport, events);
    if (kind === "type") Object.assign(view.actions[0], { kind: "type", tool: "web_fill" });
    await send({
      kind: "load",
      view,
      resources: {
        b: {
          "open-qa-asset:0": {
            css: true,
            mime: "text/css",
            content: "#neighbor{top:600px!important}#target{top:400px!important}",
          },
        },
      },
      t: wrapper ? 550 : 1100,
      playing: false,
      speed: 1,
    });
    results.push(
      await page.evaluate(
        (kind) => [
          kind,
          window.lastHighlight?.width ?? null,
          window.lastHighlight?.y ?? null,
          Number(window.lastCamera.scale.toFixed(2)),
        ],
        kind
      )
    );
  }
  assert.deepEqual(results, [
    ["role", 200, 400, 1.79],
    ["tabindex", 200, 400, 1.79],
    ["oversized target", 80, 400, 1.79],
    ["type", 80, 400, 2],
    ["click without id", 80, 400, 2],
    ["click with id", 80, 400, 2],
  ]);
}

async function verifyActionTargets(page, send, nonce) {
  await labelCases(page, send);
  await layoutCases(page, send);
  const observed = [];
  const expected = [];
  async function sample(name, phase, width, scale) {
    const frame = page.frames().find((f) => f.parentFrame() === page.mainFrame());
    await frame.waitForFunction(
      (phase) =>
        document
          .querySelector("#replay > :not([data-staging]) [data-rrweb-surface]")
          ?.shadowRoot?.querySelector("[data-phase-" + phase + "]"),
      phase,
      { timeout: 4000 }
    );
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    const actual = await page.evaluate(() => [
      window.lastHighlight?.width ?? null,
      window.lastCamera.scale,
    ]);
    observed.push([name, actual[0], ...(scale ? [actual[1]] : [])]);
    expected.push([name, width, ...(scale ? [scale] : [])]);
  }
  for (const speed of [1, 4]) {
    for (const lead of [40, 100, 300]) {
      await send({
        kind: "load",
        t: 10,
        playing: true,
        speed,
        resources: { b: {} },
        view: fixture(lead, false, 5),
      });
      await sample(`scroll ${lead}ms before click at ${speed}x`, "clicked", 80, 2);
    }
  }
  for (const clickId of [6, 999, undefined]) {
    await send({
      kind: "load",
      t: 10,
      playing: true,
      speed: 1,
      resources: { b: {} },
      view: fixture(150, true, clickId),
    });
    await sample(`before click after replacement (recorded id: ${clickId})`, "replaced", 80);
    await sample(`after click on replacement (recorded id: ${clickId})`, "clicked", 80, 2);
    await sample("removed node", "removed", 80);
    await page.evaluate(
      (nonce) =>
        document
          .querySelector("iframe")
          .contentWindow.postMessage(
            { nonce, kind: "options", options: { effects: true, camera: true } },
            "*"
          ),
      nonce
    );
    await sample("refresh after removal", "removed", 80);
    await sample("hold expires", "expired", null);
  }
  assert.deepEqual(observed, expected);
}

async function verifyPostClickScroll(page, send, nonce) {
  const viewport = { width: 1400, height: 850 };
  const body = node(3, "body", { style: "margin:0;position:relative;height:2000px" }, [
    node(4, "button", { style: "position:absolute;left:0;top:400px;width:1000px;height:30px" }),
    node(5, "button", { style: "position:absolute;left:0;top:500px;width:80px;height:30px" }),
  ]);
  const events = snapshot(
    { type: 0, id: 1, childNodes: [node(2, "html", {}, [node(6, "head", {}), body])] },
    viewport
  );
  for (const [timestamp, y] of [
    [490, 100],
    [1100, 0],
    [2000, 0],
  ])
    events.push({ type: 3, timestamp, data: { source: 3, id: 1, x: 0, y } });
  const view = replay(viewport, events);
  Object.assign(view.actions[0], { point: { x: 20, y: 410 }, start: 150, end: 900 });
  await send({ kind: "load", t: 10, playing: true, speed: 1, view, resources: { b: {} } });
  // The camera can measure the future target before rrweb scrolls it into view.
  await page.waitForFunction(() => window.highlightWidths.includes(80), undefined, {
    timeout: 2500,
  });
  assert.ok(
    await page.evaluate(() => window.highlightWidths.includes(1000)),
    "measured pre-scroll target"
  );
  // After the click, scrolling the Save button down must move its box. Tags
  // now occupies the old point, but the camera still follows Save.
  await page.waitForFunction(
    () =>
      window.lastHighlight?.width === 80 &&
      Math.abs(window.lastHighlight.y - 500) < 1 &&
      window.lastCamera.scale === 2 &&
      window.lastCamera.y === 515,
    undefined,
    { timeout: 2500 }
  );
  await page.evaluate(async (nonce) => {
    document
      .querySelector("iframe")
      .contentWindow.postMessage(
        { nonce, kind: "options", options: { effects: true, camera: true } },
        "*"
      );
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, nonce);
  assert.equal(
    await page.evaluate(() => window.lastHighlight?.width),
    1000,
    "layout refresh rechecks the click without a recorded ID"
  );
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.evaluate(
    ({ srcdoc, nonce }) => {
      const iframe = document.createElement("iframe");
      iframe.sandbox = "allow-scripts";
      iframe.width = "1400";
      iframe.height = "850";
      iframe.srcdoc = srcdoc;
      window.messages = [];
      window.highlightWidths = [];
      addEventListener("message", (e) => {
        if (e.source !== iframe.contentWindow || e.data.nonce !== nonce) return;
        window.messages.push(e.data.kind);
        if (e.data.kind === "overlay") {
          window.lastHighlight = e.data.frame.highlight;
          window.lastCamera = e.data.frame.camera;
        }
        if (e.data.kind === "overlay" && e.data.frame.highlight) {
          window.highlightWidths.push(e.data.frame.highlight.width);
        }
      });
      document.body.append(iframe);
    },
    { srcdoc, nonce }
  );
  await page.waitForFunction(() => window.messages.includes("ready"));
  async function send(data) {
    await page.evaluate(
      ({ nonce, data }) => {
        window.messages = [];
        window.highlightWidths = [];
        document.querySelector("iframe").contentWindow.postMessage({ nonce, ...data }, "*");
      },
      { nonce, data }
    );
    await page.waitForFunction(
      () => window.messages.includes("loaded") || window.messages.includes("error"),
      undefined,
      { polling: "raf" }
    );
    assert.equal(await page.evaluate(() => window.messages.includes("error")), false);
  }
  await verifyActionTargets(page, send, nonce);
  await verifyPostClickScroll(page, send, nonce);
} finally {
  await browser.close();
}
