import { describe, expect, it } from "vitest";
import type { ReplayEvent } from "@corvo/qa-engine/protocol";
import {
  CACHE_LIMITS,
  cacheBytes,
  digest,
  MAX_KEY_EVENTS,
  scanView,
  summarizeRows,
} from "./recording-scan";
import { quietRanges } from "./run-time";
import { typedTextProven, type ActionEvent } from "./typed-text";

const row = (t: number, type: number, data: ReplayEvent["event"]["data"]): ReplayEvent => ({
  seq: t,
  t,
  view: "web",
  event: { type, timestamp: t, data },
});
const mutation = (t: number, texts: unknown[] = [{ id: 1, value: "x" }]) =>
  row(t, 3, { source: 0, texts: texts as never, attributes: [], removes: [], adds: [] });

const input = (t: number, id: number, text: string) =>
  row(t, 3, { source: 5, id, text, isChecked: false });
const focus = (t: number, id: number) => row(t, 3, { source: 2, type: 5, id });
const blur = (t: number, id: number) => row(t, 3, { source: 2, type: 6, id });
const field = (id: number, attributes: Record<string, string> = {}, tagName = "input") => ({
  type: 2,
  id,
  tagName,
  attributes,
  childNodes: [],
});
const snapshot = (t: number, ...fields: ReturnType<typeof field>[]) =>
  row(t, 2, {
    node: {
      type: 0,
      id: 900,
      childNodes: [{ type: 2, id: 901, tagName: "form", attributes: {}, childNodes: fields }],
    },
    initialOffset: { top: 0, left: 0 },
  });

/** A one-view recording from rows per block, numbered as the stage does; every block is readable. */
function recording(blocks: ReplayEvent[][], checkpoint: (number | null)[] = blocks.map(() => 0)) {
  let seq = 0;
  const rows = blocks.map((block) => block.map((r) => ({ ...r, seq: ++seq })));
  const path = (i: number) => `${i}.ndjson.gz`;
  const reads: string[] = [];
  const pointer = (i: number) => ({ block: path(i), seq: rows[i][0].seq });
  // As the stage indexes them: a page address, then the full snapshot that follows it.
  type Pointer = { block: string; seq: number };
  const checkpoints: { meta: Pointer; snapshot: Pointer }[] = [];
  let meta: Pointer | undefined;
  rows.forEach((block, i) =>
    block.forEach(({ seq, event }) => {
      if (event.type === 4) meta = { block: path(i), seq };
      if (event.type === 2 && meta) checkpoints.push({ meta, snapshot: { block: path(i), seq } });
    })
  );
  return {
    reads,
    options: {
      key: "test-" + Math.random(),
      index: {
        calibrations: [] as { document: string; seq: number; browserTime: number; t: number }[],
        checkpoints,
        blocks: rows.map((block, i) => ({
          path: path(i),
          bytes: 1,
          rawBytes: 10,
          sha256: String(i).repeat(64).slice(0, 64),
          seq: { first: block[0].seq, last: block.at(-1)!.seq },
          t: { first: block[0].t, last: block.at(-1)!.t },
          timestamp: { first: block[0].event.timestamp, last: block.at(-1)!.event.timestamp },
          checkpoint:
            checkpoint[i] === null
              ? null
              : { meta: pointer(checkpoint[i]), snapshot: pointer(checkpoint[i]) },
        })),
      },
      offset: 0,
      gaps: [] as { start: number; end: number }[],
      typed: [] as { start: number; end: number }[],
      budget: { bytes: 1000 },
      read: async (b: { path: string }) => {
        reads.push(b.path);
        return rows[parseInt(b.path)];
      },
    },
  };
}
/** Whether a recording lets `value`, typed during `window`, be shown; the other rules all hold. */
async function shown(
  value: string,
  window: { start: number; end: number },
  blocks: ReplayEvent[][],
  change: (options: ReturnType<typeof recording>["options"]) => void = () => {}
) {
  const { options } = recording(blocks);
  options.typed = [window];
  change(options);
  // The rules look 300 ms around the action.
  const action: ActionEvent = {
    kind: "action",
    by: "agent",
    seq: 1,
    t: window.end - 300,
    ms: window.end - window.start - 600,
    tool: "web_fill",
    args: { value },
    target: { layer: "semantic", role: "textbox", name: "Name" },
    ok: true,
  };
  return typedTextProven({
    action,
    runActions: [action],
    stageActions: [action],
    sessions: [{ start: 0, end: Infinity }],
    trace: (await scanView(options)).trace,
  });
}

it("summarizes visible page changes, navigations and field input without keeping text", () => {
  const summary = summarizeRows(
    [
      row(0, 4, { href: "https://a.test/?token=abc", width: 800, height: 600 }),
      snapshot(10, field(3, { name: "nickname" }), field(4, { type: "password", name: "abc" })),
      mutation(1000),
      mutation(1300),
      // Empty batches, fonts and console logs change nothing on screen.
      mutation(2500, []),
      row(2600, 3, { source: 10, family: "x" }),
      row(2700, 3, { source: 11, payload: [] }),
      row(4000, 3, { source: 1, positions: [] }),
      focus(4100, 3),
      input(4100, 3, " Ada "),
      input(4200, 4, "****"),
      blur(4300, 3),
      row(9000, 4, { href: "https://a.test/next", width: 800, height: 600 }),
    ],
    { calibrations: [] }
  );
  expect(summary).toEqual({
    busy: [
      { start: 1000, end: 1300 },
      { start: 4000, end: 4300 },
    ],
    pages: [
      { seq: 0, t: 0, href: digest("https://a.test/?token=abc") },
      { seq: 9000, t: 9000, href: digest("https://a.test/next") },
    ],
    keys: [
      { t: 10, kind: "document" },
      { t: 10, kind: "field", id: 4, sensitive: true },
      { t: 10, kind: "field", id: 3, sensitive: false },
      { t: 4100, kind: "focus", id: 3 },
      { t: 4100, kind: "input", id: 3, masked: false, value: digest("Ada") },
      { t: 4200, kind: "input", id: 4, masked: true, value: digest("****") },
      { t: 4300, kind: "blur", id: 3 },
    ],
    truncatedAt: null,
  });
  expect(JSON.stringify(summary)).not.toMatch(/Ada|token|abc|nickname/);
});

const plain = [field(1), field(2), field(3)];
const window = { start: 700, end: 1300 };

it("shows typed text only when the field the keys went to shows it", async () => {
  const typed = (...rows: ReplayEvent[]) => [[snapshot(0, ...plain), ...rows]];
  expect(await shown("Ada", window, typed(focus(1000, 1), input(1050, 1, "Ada")))).toBe(true);
  // Only whitespace around the whole value is ignored, on both sides.
  expect(await shown(" Ada\n", window, typed(focus(1000, 1), input(1050, 1, "Ada ")))).toBe(true);
  expect(await shown("A da", window, typed(focus(1000, 1), input(1050, 1, "Ada")))).toBe(false);
  // Only the field's whole value counts: appended keys are not checked piece by piece.
  const appended = typed(focus(1000, 1), input(1050, 1, "Hello world"));
  expect(await shown("world", window, appended)).toBe(false);
  // The last value counts: the page changed what was typed.
  const rewritten = typed(focus(1000, 1), input(1050, 1, "Ada"), input(1060, 1, "ADA"));
  expect(await shown("Ada", window, rewritten)).toBe(false);
  // Outside the action's window, or never recorded: hidden.
  expect(await shown("Ada", window, typed(focus(100, 1), input(200, 1, "Ada")))).toBe(false);
  expect(await shown("hunter2", window, typed(focus(1000, 1)))).toBe(false);
  // A password field records asterisks, whatever it is called.
  expect(await shown("482913", window, typed(focus(1000, 1), input(1050, 1, "******")))).toBe(
    false
  );
  expect(await shown("***", window, typed(focus(1000, 1), input(1050, 1, "***")))).toBe(false);
});

it("hides typed text when the recording cannot tie it to one focused field", async () => {
  // Without focus on the field, the value came from the page, not from the keys.
  expect(await shown("Ada", window, [[snapshot(0, ...plain), input(1000, 2, "Ada")]])).toBe(false);
  // Keys went to two different fields during one action: which one is not known.
  const two = [focus(1000, 1), input(1000, 1, "Ada"), focus(1100, 2), input(1100, 2, "Ada")];
  expect(await shown("Ada", window, [[snapshot(0, ...plain), ...two]])).toBe(false);
  // The stage stamps a whole batch with one time, so order decides what had focus.
  const batch = [focus(1000, 1), input(1000, 2, "Ada"), focus(1000, 2)];
  expect(await shown("Ada", window, [[snapshot(0, ...plain), ...batch]])).toBe(false);
  const ordered = [focus(1000, 1), input(1000, 1, "Ada"), blur(1000, 1), focus(1000, 2)];
  expect(await shown("Ada", window, [[snapshot(0, ...plain), ...ordered]])).toBe(true);
  // Blur of a node that lost focus already changes nothing; blur of the focused one does.
  const moved = [focus(1000, 1), focus(1010, 2), blur(1020, 1), input(1050, 2, "Ada")];
  expect(await shown("Ada", window, [[snapshot(0, ...plain), ...moved]])).toBe(true);
  const left = [focus(1000, 2), blur(1020, 2), input(1050, 2, "Ada")];
  expect(await shown("Ada", window, [[snapshot(0, ...plain), ...left]])).toBe(false);
  // The same node id in a rebuilt document is a different field, and nothing has focus yet.
  const rebuilt = [
    snapshot(0, ...plain),
    focus(1000, 1),
    input(1000, 1, "Ada"),
    snapshot(1100, ...plain),
    focus(1150, 1),
    input(1200, 1, "Ada"),
  ];
  expect(await shown("Ada", window, [rebuilt])).toBe(false);
  expect(await shown("Ada", { start: 1120, end: 1300 }, [rebuilt])).toBe(true);
  expect(
    await shown("Ada", window, [
      [snapshot(0, ...plain), focus(700, 1), snapshot(750, ...plain), input(1000, 1, "Ada")],
    ])
  ).toBe(false);
});

it("hides typed text of fields with sensitive attributes or fields it never saw", async () => {
  const into = (node: ReturnType<typeof field>, ...before: ReplayEvent[]) =>
    shown("482913", window, [
      [snapshot(0, node, field(2)), ...before, focus(1000, 1), input(1050, 1, "482913")],
    ]);
  expect(await into(field(1, { name: "quantity", autocomplete: "off" }))).toBe(true);
  expect(await into(field(1, { autocomplete: "one-time-code" }))).toBe(false);
  expect(await into(field(1, { name: "cardNumber" }))).toBe(false);
  expect(await into(field(1, { id: "otp_1" }, "textarea"))).toBe(false);
  // Described only by a later change, or by nothing at all.
  const attributes = (t: number, changed: Record<string, string>) =>
    row(t, 3, {
      source: 0,
      texts: [],
      attributes: [{ id: 1, attributes: changed }],
      removes: [],
      adds: [],
    });
  expect(await into(field(1), attributes(500, { class: "wide" }))).toBe(true);
  expect(await into(field(1), attributes(500, { name: "password" }))).toBe(false);
  // Once sensitive, always sensitive: a page can show a password it just took.
  expect(await into(field(1, { type: "password" }), attributes(500, { type: "text" }))).toBe(false);
  expect(await into(field(3))).toBe(false);
  // A field the page added after the snapshot is known by the attributes it was added with.
  const added = (t: number, node: ReturnType<typeof field>) =>
    row(t, 3, {
      source: 0,
      texts: [],
      attributes: [],
      removes: [],
      adds: [{ parentId: 901, nextId: null, node }],
    });
  expect(await into(field(3), added(500, field(1)))).toBe(true);
  expect(await into(field(3), added(500, field(1, { name: "pin" })))).toBe(false);
  // A page copying the text into, or out of, a sensitive field gives the field away.
  const copied = (...rows: ReplayEvent[]) =>
    shown("482913", window, [
      [snapshot(0, field(1), field(2, { type: "hidden", name: "otp" })), focus(1000, 1), ...rows],
    ]);
  expect(await copied(input(1050, 1, "482913"))).toBe(true);
  expect(await copied(input(1050, 1, "482913"), input(1050, 2, "482913"))).toBe(false);
  // Asterisks give it away too, even in a field whose attributes look plain.
  expect(
    await shown("482913", window, [
      [
        snapshot(0, field(1), field(2)),
        focus(1000, 1),
        input(1050, 1, "482913"),
        input(1050, 2, "******"),
      ],
    ])
  ).toBe(false);
});

it("hides typed text when any part of the action's recording is missing", async () => {
  // The action's keys, then its last moments, are in separate blocks.
  const blocks = [
    [snapshot(0, ...plain), focus(850, 1)],
    [input(900, 1, "Ada")],
    [mutation(1000)],
    [mutation(1200)],
    [mutation(5000)],
  ];
  expect(await shown("Ada", window, blocks)).toBe(true);
  const failing = (path: string) => (options: ReturnType<typeof recording>["options"]) => {
    const { read } = options;
    options.read = (b) => (b.path === path ? Promise.reject(new Error("damaged")) : read(b));
  };
  // Middle and tail of the window; a block outside it does not matter.
  expect(await shown("Ada", window, blocks, failing("2.ndjson.gz"))).toBe(false);
  expect(await shown("Ada", window, blocks, failing("3.ndjson.gz"))).toBe(false);
  expect(await shown("Ada", window, blocks, failing("4.ndjson.gz"))).toBe(true);
  // Over budget reads the same as damaged.
  expect(
    await shown("Ada", window, blocks, (options) => {
      options.index.blocks[2].rawBytes = 5000;
    })
  ).toBe(false);
  // So does a block the index does not list at all.
  expect(
    await shown("Ada", window, blocks, (options) => {
      options.index.blocks.splice(2, 1);
    })
  ).toBe(false);
});

it("forgets focus and fields across blocks it could not read", async () => {
  const late = { start: 4900, end: 5200 };
  const blocks = [
    [snapshot(0, ...plain), focus(100, 1)],
    [mutation(3000)],
    [input(5000, 1, "Ada")],
    [mutation(9000)],
  ];
  // The snapshot that describes the field is read too, though it is far from the action.
  expect(await shown("Ada", late, blocks)).toBe(true);
  expect(
    await shown("Ada", late, blocks, (options) => {
      options.index.blocks[1].rawBytes = 5000;
    })
  ).toBe(false);
  // Focus given again does not say what the field is now.
  const refocused = [blocks[0], blocks[1], [focus(4950, 1), input(5000, 1, "Ada")], blocks[3]];
  expect(await shown("Ada", late, refocused)).toBe(true);
  expect(
    await shown("Ada", late, refocused, (options) => {
      options.index.blocks[1].rawBytes = 5000;
    })
  ).toBe(false);
});

it("treats a summary that reached its limit as incomplete from there on", async () => {
  const noise = Array.from({ length: MAX_KEY_EVENTS }, () => focus(1100, 2));
  const typed = [snapshot(0, ...plain), focus(1000, 1), input(1050, 1, "Ada")];
  expect(await shown("Ada", window, [[...typed, focus(1100, 2)]])).toBe(true);
  // The dropped events could show the text going somewhere else.
  expect(await shown("Ada", window, [[...typed, ...noise]])).toBe(false);
  // An action that ended before the limit is still complete; one in the next block is not.
  expect(await shown("Ada", { start: 800, end: 1090 }, [[...typed, ...noise]])).toBe(true);
  const next = [focus(2000, 1), input(2050, 1, "Bob")];
  expect(await shown("Bob", { start: 1900, end: 2100 }, [typed, next])).toBe(true);
  expect(await shown("Bob", { start: 1900, end: 2100 }, [[...typed, ...noise], next])).toBe(false);
});

it("reads only blocks near the windows, within budget, and treats unread blocks as busy", async () => {
  const { options, reads } = recording([
    [mutation(0), mutation(4000)],
    [mutation(5000), mutation(5400), mutation(9000)],
    [mutation(10000), mutation(14000)],
  ]);
  options.offset = 100;
  options.gaps = [{ start: 5500, end: 12500 }];
  options.index.blocks[2].rawBytes = 5000;
  const result = await scanView(options);
  // Block 0 is outside the gap; block 2 is over budget and counts as busy throughout.
  expect(reads).toEqual(["1.ndjson.gz"]);
  expect(result.busy).toEqual([
    { start: 5100, end: 5500 },
    { start: 9100, end: 9100 },
    { start: 10100, end: 14100 },
  ]);
  // Summaries are cached: a second scan reads nothing new, even with no budget left.
  await scanView({ ...options, budget: { bytes: 0 } });
  expect(reads).toEqual(["1.ndjson.gz"]);
});

it("finds page changes when the player shows them, and typing when the stage received it", async () => {
  const { options, reads } = recording([
    [snapshot(0, ...plain), focus(1000, 1), input(1050, 1, "Ada"), mutation(4000)],
    [row(5000, 4, { href: "https://a.test/", width: 800, height: 600 }), mutation(9000)],
  ]);
  // Everything counts from the first event, which arrived 350 ms late.
  options.index.calibrations = [{ document: "a", seq: 1, browserTime: 0, t: 350 }];
  options.offset = 100;
  options.typed = [{ start: 900, end: 1100 }];
  // Only where the player shows them do the second block's changes reach this gap.
  options.gaps = [{ start: 9400, end: 9500 }];
  const { busy, trace } = await scanView(options);
  expect(reads).toHaveLength(2);
  expect(busy).toEqual([
    { start: 1450, end: 1500 },
    { start: 4450, end: 4450 },
    { start: 9450, end: 9450 },
  ]);
  expect(trace.inputs).toMatchObject([{ t: 1050 }]);
});

describe("a page that changes during an idle gap", () => {
  /** A page shown from `timestamp`, which reached the stage 100 ms later. */
  const page = (timestamp: number, href: string) => [
    {
      ...row(timestamp + 100, 4, { href, width: 800, height: 600 }),
      event: { type: 4, timestamp, data: { href, width: 800, height: 600 } },
    },
    {
      ...snapshot(timestamp + 110, ...plain),
      event: { ...snapshot(0).event, timestamp: timestamp + 10 },
    },
  ];
  // The first page's last frame plays at 5450 and arrived at 5550; the gap starts between the two.
  // That frame keeps 300 ms around it, so the quiet part starts at 5750.
  const first = [
    ...page(0, "https://a.test/"),
    { ...mutation(5550), event: { ...mutation(0).event, timestamp: 5450 } },
  ];
  const gap = { start: 5500, end: 12_500 };
  async function scan(
    blocks: ReplayEvent[][],
    change: (options: ReturnType<typeof recording>["options"]) => void = () => {}
  ) {
    const { options, reads } = recording(blocks);
    // Each page is a document of its own, placed where its browser says.
    options.index.calibrations = options.index.blocks.map(({ seq, timestamp }, i) => ({
      document: String(i),
      seq: seq.first,
      browserTime: timestamp.first,
      t: timestamp.first,
    }));
    options.gaps = [gap];
    change(options);
    const { busy } = await scanView(options);
    return { reads, quiet: quietRanges([gap], busy) };
  }

  it("keeps the moment it navigates, reading the page before it", async () => {
    const { reads, quiet } = await scan([first, page(9000, "https://a.test/next")]);
    expect(reads).toEqual(["0.ndjson.gz", "1.ndjson.gz"]);
    expect(quiet).toEqual([
      { start: 5750, end: 8700 },
      { start: 9300, end: 12_500 },
    ]);
  });

  it("counts the page as changed when the page before it is over budget", async () => {
    const { reads, quiet } = await scan([first, page(9000, "https://a.test/")], (options) => {
      options.index.blocks[0].rawBytes = 5000;
    });
    expect(reads).toEqual(["1.ndjson.gz"]);
    expect(quiet).toEqual([
      { start: 5750, end: 8700 },
      { start: 9300, end: 12_500 },
    ]);
  });

  it.each([
    ["the page reloads at the same address", [first, page(9000, "https://a.test/")]],
    ["the recording starts", [page(9000, "https://a.test/")]],
  ])("stays idle when %s", async (_, blocks) => {
    expect((await scan(blocks)).quiet).toEqual([
      { start: blocks.length > 1 ? 5750 : 5500, end: gap.end },
    ]);
  });
});

it("reads and counts a block once when two requests miss it together", async () => {
  const scan = () => {
    const { options, reads } = recording([[snapshot(0, ...plain), input(100, 1, "Ada")]]);
    return { options: { ...options, gaps: [{ start: 0, end: 200 }] }, reads };
  };
  const alone = scan();
  let before = cacheBytes();
  await scanView(alone.options);
  const once = cacheBytes() - before;
  expect(once).toBeGreaterThan(0);
  const together = scan();
  before = cacheBytes();
  const [a, b] = await Promise.all([scanView(together.options), scanView(together.options)]);
  expect(a).toEqual(b);
  expect(together.reads).toHaveLength(1);
  expect(cacheBytes() - before).toBe(once);
  // A failed read is shared too, but not remembered.
  const failing = scan();
  const { read } = failing.options;
  let calls = 0;
  failing.options.read = async () => {
    calls++;
    throw new Error("damaged");
  };
  const failed = await Promise.all([scanView(failing.options), scanView(failing.options)]);
  expect(calls).toBe(1);
  for (const { trace } of failed) expect(trace.incomplete).toEqual([{ start: 0, end: 100 }]);
  expect((await scanView({ ...failing.options, read })).trace.incomplete).toEqual([]);
});

it("keeps the summary cache within its byte limit", async () => {
  const saved = { ...CACHE_LIMITS };
  CACHE_LIMITS.bytes = 4000;
  try {
    for (let i = 0; i < 40; i++) {
      const { options } = recording([
        Array.from({ length: 5 }, (_, n) => input(n, n, "x".repeat(2000))),
      ]);
      await scanView({ ...options, gaps: [{ start: 0, end: 100 }] });
    }
    expect(cacheBytes()).toBeLessThanOrEqual(4000);
    expect(cacheBytes()).toBeGreaterThan(0);
  } finally {
    Object.assign(CACHE_LIMITS, saved);
  }
});
