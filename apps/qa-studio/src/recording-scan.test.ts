import { expect, it } from "vitest";
import type { ReplayEvent } from "@corvo/qa-engine/protocol";
import { scanView, summarizeRows, typedValueVisible } from "./recording-scan";

const row = (t: number, type: number, data: ReplayEvent["event"]["data"]): ReplayEvent => ({
  seq: t,
  t,
  view: "web",
  event: { type, timestamp: t, data },
});
const mutation = (t: number, texts: unknown[] = [{ id: 1, value: "x" }]) =>
  row(t, 3, { source: 0, texts: texts as never, attributes: [], removes: [], adds: [] });

it("summarizes visible page changes, navigations and recorded input values", () => {
  const summary = summarizeRows([
    row(0, 4, { href: "https://a.test/", width: 800, height: 600 }),
    row(10, 2, { node: {}, initialOffset: {} }),
    mutation(1000),
    mutation(1300),
    // Empty batches, fonts and console logs change nothing on screen.
    mutation(2500, []),
    row(2600, 3, { source: 10, family: "x" }),
    row(2700, 3, { source: 11, payload: [] }),
    row(4000, 3, { source: 1, positions: [] }),
    row(4100, 3, { source: 5, id: 3, text: "Ada", isChecked: false }),
    row(9000, 4, { href: "https://a.test/next", width: 800, height: 600 }),
  ]);
  expect(summary).toEqual({
    busy: [
      { start: 1000, end: 1300 },
      { start: 4000, end: 4100 },
    ],
    pages: [
      { t: 0, href: "https://a.test/" },
      { t: 9000, href: "https://a.test/next" },
    ],
    inputs: [{ t: 4100, text: "Ada" }],
  });
});

it("shows typed text only when the recording shows it in a plain field", () => {
  const inputs = [
    { t: 1050, text: "Ada" },
    { t: 2050, text: "******" },
    { t: 3050, text: "Hello world" },
  ];
  expect(typedValueVisible("Ada", inputs, { start: 700, end: 2500 })).toBe(true);
  // A password field records asterisks, whatever the field is called.
  expect(typedValueVisible("482913", inputs, { start: 1700, end: 3500 })).toBe(false);
  // Appended keystrokes appear inside the field's whole value.
  expect(typedValueVisible("world", inputs, { start: 2700, end: 4500 })).toBe(true);
  // Outside the action's window, or never recorded: hidden.
  expect(typedValueVisible("Ada", inputs, { start: 2700, end: 4500 })).toBe(false);
  expect(typedValueVisible("hunter2", [], { start: 0, end: 9999 })).toBe(false);
  expect(typedValueVisible("***", [{ t: 1, text: "***" }], { start: 0, end: 9 })).toBe(false);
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
