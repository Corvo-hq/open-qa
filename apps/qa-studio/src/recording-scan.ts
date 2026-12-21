import type { ReplayEvent, ReplayIndex } from "@corvo/qa-engine/protocol";

/** What a recording block shows happening, in stage time. Small enough to cache per block. */
export type BlockSummary = {
  /** Merged spans where the page visibly changed or the pointer moved. */
  busy: { start: number; end: number }[];
  /** Page addresses from rrweb Meta rows; a new address means the page navigated. */
  pages: { t: number; href: string }[];
  /** Values rrweb recorded for input fields. Password fields record as asterisks. */
  inputs: { t: number; text: string }[];
};

// Mutation, pointer, scroll, viewport, input, touch, media, style, canvas, drag and selection
// changes are visible. Font loading (10) and console logs (11) are not.
const QUIET_SOURCES = new Set([10, 11]);
const MERGE_MS = 500;
const MAX_INPUTS = 500;
const MAX_TEXT = 2000;

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0;

function visible(data: Record<string, unknown>) {
  if (typeof data.source !== "number" || QUIET_SOURCES.has(data.source)) return false;
  // rrweb emits empty mutation batches; only real DOM changes count.
  if (data.source === 0)
    return ["adds", "removes", "texts", "attributes"].some((key) => nonEmpty(data[key]));
  return true;
}

export function summarizeRows(rows: readonly ReplayEvent[]): BlockSummary {
  const busy: BlockSummary["busy"] = [];
  const pages: BlockSummary["pages"] = [];
  const inputs: BlockSummary["inputs"] = [];
  for (const row of rows) {
    const data = record(row.event.data);
    if (row.event.type === 4 && data && typeof data.href === "string")
      pages.push({ t: row.t, href: data.href.slice(0, MAX_TEXT) });
    if (row.event.type !== 3 || !data || !visible(data)) continue;
    const last = busy.at(-1);
    if (last && row.t - last.end <= MERGE_MS) last.end = Math.max(last.end, row.t);
    else busy.push({ start: row.t, end: row.t });
    if (data.source === 5 && typeof data.text === "string" && inputs.length < MAX_INPUTS)
      inputs.push({ t: row.t, text: data.text.slice(0, MAX_TEXT) });
  }
  return { busy, pages, inputs };
}

type Block = ReplayIndex["blocks"][number];
const cache = new Map<string, BlockSummary>();
const CACHE_LIMIT = 4000;

/**
 * Summaries of the blocks of one view that overlap `windows` (run time). Blocks are immutable, so
 * summaries are cached by content hash. Blocks it could not read within budget count as busy, so
 * their time is never shortened.
 */
export async function scanView(options: {
  key: string;
  index: Pick<ReplayIndex, "blocks">;
  offset: number;
  windows: readonly { start: number; end: number }[];
  budget: { bytes: number };
  read: (block: Block) => Promise<readonly ReplayEvent[]>;
}) {
  const { index, offset, windows, budget } = options;
  const summaries: BlockSummary[] = [];
  const unread: { start: number; end: number }[] = [];
  for (const block of index.blocks) {
    const start = block.t.first + offset,
      end = block.t.last + offset;
    if (!windows.some((w) => start <= w.end && end >= w.start)) continue;
    const key = `${options.key}|${block.path}|${block.sha256}`;
    let summary = cache.get(key);
    if (!summary) {
      if (block.rawBytes > budget.bytes) {
        unread.push({ start, end });
        continue;
      }
      budget.bytes -= block.rawBytes;
      try {
        summary = summarizeRows(await options.read(block));
      } catch {
        unread.push({ start, end });
        continue;
      }
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      cache.set(key, summary);
    }
    summaries.push(summary);
  }
  const shift = <T extends { t: number }>(items: T[]) =>
    items.map((i) => ({ ...i, t: i.t + offset }));
  const busy = summaries
    .flatMap((s) => s.busy)
    .map((b) => ({ start: b.start + offset, end: b.end + offset }));
  // A page address that differs from the previous one is a navigation: the page changed.
  const pages = shift(summaries.flatMap((s) => s.pages)).sort((a, b) => a.t - b.t);
  for (let i = 1; i < pages.length; i++)
    if (pages[i].href !== pages[i - 1].href) busy.push({ start: pages[i].t, end: pages[i].t });
  return {
    busy: [...busy, ...unread],
    inputs: shift(summaries.flatMap((s) => s.inputs)).sort((a, b) => a.t - b.t),
    unread,
  };
}

const MASKED_INPUT = /^\*+$/;
/**
 * Whether a typed value may be shown as text: the recording must show the value in a field that
 * rrweb did not mask. rrweb records password fields as asterisks whatever their name, so their
 * values never match, and a value it never saw (no recording, or keys sent somewhere unknown)
 * stays hidden. Text shown this way is already visible in the replay itself.
 */
export function typedValueVisible(
  value: string,
  inputs: readonly { t: number; text: string }[],
  window: { start: number; end: number }
) {
  const typed = value.trim();
  if (!typed || MASKED_INPUT.test(typed)) return false;
  return inputs.some(
    (i) =>
      i.t >= window.start &&
      i.t <= window.end &&
      !MASKED_INPUT.test(i.text) &&
      i.text.includes(typed)
  );
}
