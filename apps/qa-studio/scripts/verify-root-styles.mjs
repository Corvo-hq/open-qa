import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { frameHtml } from "../src/replay-frame.ts";
import { verifyActionTargets } from "./verify-action-targets.mjs";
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
let nextId = 1;
const elem = (tagName, attributes = {}, childNodes = []) => ({
  type: 2,
  id: nextId++,
  tagName,
  attributes,
  childNodes,
});
const text = (textContent) => ({ type: 3, id: nextId++, textContent });
const css = text(
  ':root[data-theme]{--heading:monospace} :not(:root){--other:yes} [data-theme=":root"]{--literal:":root";--asset:url("icons/:root.svg")} /* :root */ .escaped\\:root{--escaped:yes}'
);
const style = elem("style", {}, [css]);
const head = elem("head", {}, [
  style,
  elem("style", {}, [
    text(
      ":root{--paper:rgb(20,20,20)}body{position:relative;background-color:var(--paper,white);transition:background-color 3s linear}"
    ),
  ]),
  elem("link", { rel: "stylesheet", href: "open-qa-asset:0" }),
  elem("link", { rel: "stylesheet", _cssText: ":root.dark-mode{--inline:yes}" }),
]);
const body = elem("body", {}, [
  elem("header", {}, [text("Workshop handbook")]),
  elem("button", { style: "position:absolute;left:0;top:400px;width:1000px;height:30px" }, [
    text("Tags"),
  ]),
  elem("button", { style: "position:absolute;left:0;top:500px;width:80px;height:30px" }, [
    text("Save"),
  ]),
  elem("div", { style: "height:30px;overflow:auto", rr_scrollTop: 40 }, [
    elem("div", { style: "height:500px" }),
  ]),
  elem("div", { style: "height:1600px" }),
  elem("p", { class: "escaped:root" }, [text("Session notes")]),
]);
const html = elem("html", { class: "dark-mode", "data-theme": ":root" }, [head, body]);
const doc = { type: 0, id: nextId++, childNodes: [html] };
const add = elem("style");
const badge = elem("span", {
  id: "badge",
  style: "background:var(--paint,white);transition:background-color 3s linear",
});
const incremental = (timestamp, data) => ({ type: 3, timestamp, data });
const mutation = (timestamp, fields) =>
  incremental(timestamp, {
    source: 0,
    texts: [],
    adds: [],
    removes: [],
    attributes: [],
    ...fields,
  });
const events = [
  { type: 4, timestamp: 0, data: { width: 1400, height: 850, href: "about:blank" } },
  { type: 2, timestamp: 1, data: { node: doc, initialOffset: { top: 0, left: 0 } } },
  mutation(100, {
    texts: [{ id: css.id, value: ":root{--updated:yes}" }],
    adds: [
      { parentId: head.id, nextId: null, node: add },
      { parentId: body.id, nextId: null, node: badge },
      { parentId: add.id, nextId: null, node: text(":root{--added:yes;--paint:rgb(0,0,200)}") },
    ],
  }),
  incremental(200, {
    source: 8,
    id: style.id,
    adds: [{ rule: ":root{--inserted:yes}", index: 0 }],
  }),
  incremental(300, {
    source: 15,
    id: doc.id,
    styleIds: [1],
    styles: [{ styleId: 1, rules: [{ rule: ":root{--adopted:yes}", index: 0 }] }],
  }),
  incremental(375, {
    source: 13,
    styleId: 1,
    index: [0],
    set: { property: "--value", value: '":root"' },
  }),
  incremental(400, { source: 8, styleId: 1, replaceSync: ":root{--replaced:yes}" }),
  incremental(490, { source: 3, id: doc.id, x: 0, y: 100 }),
  incremental(500, { source: 8, styleId: 1, replace: ":root{--async:yes}" }),
  incremental(600, { source: 15, id: doc.id, styleIds: [] }),
  incremental(1100, { source: 3, id: doc.id, x: 0, y: 0 }),
];
const nextMetaSeq = events.length + 1;
events.push({ ...events[0], timestamp: 2000 }, { ...events[1], timestamp: 2001 });
const rows = events.map((event, i) => ({ seq: i + 1, t: event.timestamp, event, view: "web" }));
const view = {
  viewport: { width: 1400, height: 850 },
  offset: 0,
  index: {
    view: "web",
    calibrations: [],
    blocks: [{ path: "block" }],
    checkpoints: [
      { meta: { seq: 1, block: "block" }, snapshot: { seq: 2, block: "block" } },
      {
        meta: { seq: nextMetaSeq, block: "block" },
        snapshot: { seq: nextMetaSeq + 1, block: "block" },
      },
    ],
  },
  blocks: { block: rows },
  actions: [
    {
      seq: 1,
      view: "web",
      kind: "click",
      tool: "web_click",
      label: "Click Save",
      role: "button",
      name: "Save",
      point: { x: 20, y: 410 },
      start: 150,
      end: 900,
    },
  ],
};
const resources = {
  block: {
    "open-qa-asset:1": { css: true, mime: "text/css", content: ":root{--imported:yes}" },
    "open-qa-asset:0": {
      css: true,
      mime: "text/css",
      content: `
  @import url("open-qa-asset:1");
  @media all {@layer theme {@supports (display:grid) {:root{--brand:#206ea7}}}}
  html{font-size:20px}body{margin:0}header{padding:24px;background:var(--brand);color:white;font:32px var(--heading,serif)}p{padding-left:1rem}
`,
    },
  },
};
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  // Capture the first presented style in the sandbox, independently of how
  // quickly Playwright gets scheduled after the loaded message.
  await page.addInitScript(() => {
    new MutationObserver((records) => {
      for (const { target } of records) {
        if (target.hasAttribute("data-staging")) continue;
        const body = target
          .querySelector("[data-rrweb-surface]")
          ?.shadowRoot?.querySelector("body");
        if (body) target.dataset.presentedColor = getComputedStyle(body).backgroundColor;
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["data-staging"] });
  });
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
  await send({ kind: "load", view, resources, t: 10, playing: false, speed: 1 });
  const surface = page.frameLocator("iframe").locator("[data-rrweb-surface]");
  const presentedColor = () =>
    surface.evaluate((el) => el.closest("[data-presented-color]")?.dataset.presentedColor);
  const property = (selector, prop) =>
    surface
      .locator(selector)
      .evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop), prop);
  assert.equal(await presentedColor(), "rgb(20, 20, 20)", "theme at load");
  assert.equal(await property("header", "background-color"), "rgb(32, 110, 167)");
  assert.equal(await property("header", "font-family"), "monospace");
  assert.equal(await property("html", "--imported"), "yes");
  assert.equal(await property("html", "--literal"), '":root"');
  assert.match(await property("html", "--asset"), /icons\/:root\.svg/);
  assert.match(await surface.locator("head style").first().textContent(), /\/\* :root \*\//);
  assert.equal(await property("p", "--escaped"), "yes");
  assert.equal(await property("html", "--other"), "");
  assert.equal(await property("body", "--other"), "yes");
  assert.equal(await property("body", "--inline"), "yes");
  assert.equal(await property("html", "font-size"), "20px");
  assert.equal(await property("body", "margin-left"), "0px");
  // rem is relative to the sandbox document, even with a 20px recorded html element.
  assert.equal(await property("p", "padding-left"), "16px");
  await send({ kind: "seek", t: 350, playing: false });
  assert.equal(await presentedColor(), "rgb(20, 20, 20)", "theme at seek");
  for (const prop of ["--updated", "--added", "--inserted", "--adopted"])
    assert.equal(await property("html", prop), "yes", prop);
  await send({ kind: "seek", t: 380, playing: false });
  assert.equal(await property("html", "--value"), '":root"');
  for (const [t, prop] of [
    [450, "--replaced"],
    [550, "--async"],
  ]) {
    await send({ kind: "seek", t, playing: false });
    assert.equal(await property("html", prop), "yes", prop);
  }
  assert.equal(
    await property("#badge", "background-color"),
    "rgb(0, 0, 200)",
    "inserted theme before a seek scroll"
  );
  await send({ kind: "seek", t: 650, playing: false });
  assert.equal(await property("html", "--async"), "");
  await send({ kind: "seek", t: 10, playing: true });
  await surface.locator("html").evaluate(
    (el) =>
      new Promise((resolve, reject) => {
        const timeout = performance.now() + 3000;
        function poll() {
          if (getComputedStyle(el).getPropertyValue("--inserted") === "yes") resolve();
          else if (performance.now() > timeout)
            reject(Error("Timed out waiting for live insertRule"));
          else requestAnimationFrame(poll);
        }
        poll();
      })
  );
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
  await send({ kind: "advance", t: 2010 });
  assert.equal(await presentedColor(), "rgb(20, 20, 20)", "theme at checkpoint");
  await send({ kind: "seek", t: 10, playing: false });
  assert.equal(await property("html", "--inserted"), "");
  assert.equal(await property("header", "background-color"), "rgb(32, 110, 167)");
} finally {
  await browser.close();
}
