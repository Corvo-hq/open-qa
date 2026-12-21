import { expect, it } from "vitest";
import type { ReplayEvent } from "@corvo/qa-engine/protocol";
import {
  CACHE_LIMITS,
  cacheBytes,
  digest,
  scanView,
  summarizeRows,
  typedValueVisible,
  type FieldTrace,
} from "./recording-scan";

const row = (t: number, type: number, data: ReplayEvent["event"]["data"]): ReplayEvent => ({
  seq: t,
  t,
  view: "web",
  event: { type, timestamp: t, data },
});
const mutation = (t: number, texts: unknown[] = [{ id: 1, value: "x" }]) =>
  row(t, 3, { source: 0, texts: texts as never, attributes: [], removes: [], adds: [] });

it("summarizes visible page changes, navigations and field input without keeping text", () => {
  const summary = summarizeRows([
    row(0, 4, { href: "https://a.test/?token=abc", width: 800, height: 600 }),
    row(10, 2, { node: {}, initialOffset: {} }),
    mutation(1000),
    mutation(1300),
    // Empty batches, fonts and console logs change nothing on screen.
    mutation(2500, []),
    row(2600, 3, { source: 10, family: "x" }),
    row(2700, 3, { source: 11, payload: [] }),
    row(4000, 3, { source: 1, positions: [] }),
    row(4100, 3, { source: 2, type: 5, id: 3 }),
    row(4100, 3, { source: 5, id: 3, text: " Ada ", isChecked: false }),
    row(4200, 3, { source: 5, id: 4, text: "****", isChecked: false }),
    row(4300, 3, { source: 2, type: 6, id: 3 }),
    row(9000, 4, { href: "https://a.test/next", width: 800, height: 600 }),
  ]);
  expect(summary).toEqual({
    busy: [
      { start: 1000, end: 1300 },
      { start: 4000, end: 4300 },
    ],
    pages: [
      { t: 0, href: digest("https://a.test/?token=abc") },
      { t: 9000, href: digest("https://a.test/next") },
    ],
    snapshots: [10],
    focus: [
      { t: 4100, id: 3 },
      { t: 4300, id: null, blur: 3 },
    ],
    inputs: [
      { t: 4100, id: 3, masked: false, value: digest("Ada") },
      { t: 4200, id: 4, masked: true, value: digest("****") },
    ],
  });
  expect(JSON.stringify(summary)).not.toMatch(/Ada|token|abc/);
});

const trace = (
  inputs: [number, number, string][],
  focus: [number, number | null][],
  snapshots: number[] = []
): FieldTrace => ({
  inputs: inputs.map(([t, id, text]) => ({
    t,
    id,
    masked: /^\*+$/.test(text),
    value: digest(text),
  })),
  focus: focus.map(([t, id]) => ({ t, id })),
  snapshots,
});

it("shows typed text only when the field the keys went to shows it", () => {
  const fields = trace(
    [
      [1050, 1, "Ada"],
      [2050, 2, "******"],
      [3050, 3, "Hello world"],
    ],
    [
      [1000, 1],
      [2000, 2],
      [3000, 3],
    ]
  );
  expect(typedValueVisible("Ada", fields, { start: 700, end: 1500 })).toBe(true);
  // A password field records asterisks, whatever the field is called.
  expect(typedValueVisible("482913", fields, { start: 1700, end: 2500 })).toBe(false);
  // Only the field's whole value counts: appended keys are not checked piece by piece.
  expect(typedValueVisible("world", fields, { start: 2700, end: 3500 })).toBe(false);
  expect(typedValueVisible("Hello world", fields, { start: 2700, end: 3500 })).toBe(true);
  // Outside the action's window, or never recorded: hidden.
  expect(typedValueVisible("Ada", fields, { start: 2700, end: 3500 })).toBe(false);
  expect(typedValueVisible("hunter2", trace([], []), { start: 0, end: 9999 })).toBe(false);
  expect(typedValueVisible("***", trace([[1, 1, "***"]], [[0, 1]]), { start: 0, end: 9 })).toBe(
    false
  );
});

it("hides typed text when the recording cannot tie it to one focused field", () => {
  // A password typed into a focused field and copied by the page into an unfocused plain field.
  const copied = trace(
    [
      [1000, 1, "**********"],
      [1020, 2, "s3cret-pin"],
    ],
    [[1000, 1]]
  );
  expect(typedValueVisible("s3cret-pin", copied, { start: 800, end: 1300 })).toBe(false);
  // Without focus on the field, the value came from the page, not from the keys.
  expect(typedValueVisible("Ada", trace([[1000, 2, "Ada"]], []), { start: 0, end: 2000 })).toBe(
    false
  );
  // Keys went to two different fields during one action: which one is not known.
  const two = trace(
    [
      [1000, 1, "Ada"],
      [1100, 2, "Ada"],
    ],
    [
      [1000, 1],
      [1100, 2],
    ]
  );
  expect(typedValueVisible("Ada", two, { start: 800, end: 1300 })).toBe(false);
  // The same node id in a rebuilt document is a different field.
  const rebuilt = trace(
    [
      [1000, 1, "Ada"],
      [1200, 1, "Ada"],
    ],
    [
      [1000, 1],
      [1100, null],
      [1150, 1],
    ],
    [1100]
  );
  expect(typedValueVisible("Ada", rebuilt, { start: 800, end: 1300 })).toBe(false);
  expect(typedValueVisible("Ada", rebuilt, { start: 1120, end: 1300 })).toBe(true);
});

it("reads only blocks near the windows, within budget, and treats unread blocks as busy", async () => {
  const block = (path: string, first: number, last: number, rawBytes = 10) => ({
    path,
    bytes: 1,
    rawBytes,
    sha256: path.padEnd(64, "0"),
    seq: { first, last },
    t: { first, last },
    timestamp: { first, last },
    checkpoint: { meta: { block: path, seq: first }, snapshot: { block: path, seq: first } },
  });
  const reads: string[] = [];
  const contents: Record<string, ReplayEvent[]> = {
    "1.ndjson.gz": [mutation(1000)],
    "2.ndjson.gz": [mutation(6000)],
    "3.ndjson.gz": [mutation(12000)],
  };
  const options = {
    key: "test-" + Math.random(),
    index: {
      blocks: [
        block("1.ndjson.gz", 0, 4000),
        block("2.ndjson.gz", 5000, 9000),
        block("3.ndjson.gz", 10000, 14000, 1000),
      ],
    },
    offset: 100,
    windows: [{ start: 5500, end: 12500 }],
    read: async (b: { path: string }) => {
      reads.push(b.path);
      return contents[b.path];
    },
  };
  const result = await scanView({ ...options, budget: { bytes: 500 } });
  // Block 1 is outside the window; block 3 is over budget and counts as busy throughout.
  expect(reads).toEqual(["2.ndjson.gz"]);
  expect(result.busy).toEqual([
    { start: 6100, end: 6100 },
    { start: 10100, end: 14100 },
  ]);
  // Summaries are cached: a second scan reads nothing new.
  await scanView({ ...options, budget: { bytes: 500 } });
  expect(reads).toEqual(["2.ndjson.gz"]);
});

it("forgets focus across blocks it did not read and resolves Blur after a move", async () => {
  const block = (path: string, first: number, last: number) => ({
    path,
    bytes: 1,
    rawBytes: 10,
    sha256: path.padEnd(64, "1"),
    seq: { first, last },
    t: { first, last },
    timestamp: { first, last },
    checkpoint: { meta: { block: path, seq: first }, snapshot: { block: path, seq: first } },
  });
  const contents: Record<string, ReplayEvent[]> = {
    "a.ndjson.gz": [
      row(100, 3, { source: 2, type: 5, id: 7 }),
      row(200, 3, { source: 2, type: 5, id: 8 }),
      // Blur of the node that lost focus already changes nothing.
      row(210, 3, { source: 2, type: 6, id: 7 }),
    ],
    "b.ndjson.gz": [row(5000, 3, { source: 2, type: 6, id: 8 })],
    "c.ndjson.gz": [row(9000, 3, { source: 5, id: 8, text: "Ada", isChecked: false })],
  };
  const result = await scanView({
    key: "focus-" + Math.random(),
    index: {
      blocks: [
        block("a.ndjson.gz", 100, 210),
        block("b.ndjson.gz", 5000, 5000),
        block("c.ndjson.gz", 9000, 9000),
      ],
    },
    offset: 0,
    windows: [
      { start: 0, end: 300 },
      { start: 8900, end: 9100 },
    ],
    budget: { bytes: 1000 },
    read: async (b: { path: string }) => contents[b.path],
  });
  // Block b (where node 8 lost focus) was not read, so focus at 9 s is not known.
  expect(result.trace.focus).toEqual([
    { t: 100, id: 7 },
    { t: 200, id: 8 },
    { t: 9000, id: null },
  ]);
  expect(typedValueVisible("Ada", result.trace, { start: 8900, end: 9100 })).toBe(false);
});

it("keeps the summary cache within its byte limit", async () => {
  const saved = { ...CACHE_LIMITS };
  CACHE_LIMITS.bytes = 4000;
  try {
    for (let i = 0; i < 40; i++)
      await scanView({
        key: "bytes-" + i,
        index: {
          blocks: [
            {
              path: "x.ndjson.gz",
              bytes: 1,
              rawBytes: 10,
              sha256: "f".repeat(64),
              seq: { first: 1, last: 1 },
              t: { first: 0, last: 100 },
              timestamp: { first: 0, last: 100 },
              checkpoint: {
                meta: { block: "x.ndjson.gz", seq: 1 },
                snapshot: { block: "x.ndjson.gz", seq: 1 },
              },
            },
          ],
        },
        offset: 0,
        windows: [{ start: 0, end: 100 }],
        budget: { bytes: 1000 },
        read: async () =>
          Array.from({ length: 5 }, (_, n) =>
            row(n, 3, { source: 5, id: n, text: "x".repeat(2000), isChecked: false })
          ),
      });
    expect(cacheBytes()).toBeLessThanOrEqual(4000);
    expect(cacheBytes()).toBeGreaterThan(0);
  } finally {
    Object.assign(CACHE_LIMITS, saved);
  }
});
