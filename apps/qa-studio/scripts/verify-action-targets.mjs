import assert from "node:assert/strict";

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
  const events = [
    { type: 4, timestamp: 0, data: { ...viewport, href: "about:blank" } },
    { type: 2, timestamp: 1, data: { node: doc, initialOffset: { top: 0, left: 0 } } },
  ];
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

export async function verifyActionTargets(page, send, nonce) {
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
