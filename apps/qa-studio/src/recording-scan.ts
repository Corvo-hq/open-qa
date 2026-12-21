import { createHash } from "node:crypto";
import type { ReplayEvent, ReplayIndex } from "@corvo/qa-engine/protocol";

/**
 * What a recording block shows happening, in stage time. Small enough to cache per block, and it
 * keeps no recorded text: field values and page addresses are stored only as short digests.
 */
export type BlockSummary = {
  /** Merged spans where the page visibly changed or the pointer moved. */
  busy: { start: number; end: number }[];
  /** Digests of page addresses from rrweb Meta rows; a new address means the page navigated. */
  pages: { t: number; href: string }[];
  /** Full snapshots: the document is rebuilt and node ids start over. */
  snapshots: number[];
  /** rrweb Focus (`id`) and Blur (`blur`) of a node. */
  focus: { t: number; id: number | null; blur?: number }[];
  /** Values rrweb recorded per field node. Password fields record as asterisks (`masked`). */
  inputs: { t: number; id: number; masked: boolean; value: string }[];
};

// Mutation, pointer, scroll, viewport, input, touch, media, style, canvas, drag and selection
// changes are visible. Font loading (10) and console logs (11) are not.
const QUIET_SOURCES = new Set([10, 11]);
const MERGE_MS = 500;
const MAX_INPUTS = 500;
const MAX_FOCUS = 500;
const MASKED_INPUT = /^\*+$/;

/** A digest of a value, so cached summaries can compare values without keeping them. */
export const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url").slice(0, 22);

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
  const summary: BlockSummary = { busy: [], pages: [], snapshots: [], focus: [], inputs: [] };
  const { busy, inputs, focus } = summary;
  for (const row of rows) {
    const data = record(row.event.data);
    if (row.event.type === 4 && data && typeof data.href === "string")
      summary.pages.push({ t: row.t, href: digest(data.href) });
    if (row.event.type === 2) summary.snapshots.push(row.t);
    if (row.event.type !== 3 || !data || !visible(data)) continue;
    const last = busy.at(-1);
    if (last && row.t - last.end <= MERGE_MS) last.end = Math.max(last.end, row.t);
    else busy.push({ start: row.t, end: row.t });
    if (data.source === 2 && typeof data.id === "number" && focus.length < MAX_FOCUS) {
      if (data.type === 5) focus.push({ t: row.t, id: data.id });
      if (data.type === 6) focus.push({ t: row.t, id: null, blur: data.id });
    }
    if (
      data.source === 5 &&
      typeof data.id === "number" &&
      typeof data.text === "string" &&
      inputs.length < MAX_INPUTS
    ) {
      const text = data.text.trim();
      inputs.push({ t: row.t, id: data.id, masked: MASKED_INPUT.test(text), value: digest(text) });
    }
  }
  return summary;
}

type Block = ReplayIndex["blocks"][number];
type Cached = { summary: BlockSummary; bytes: number };
const cache = new Map<string, Cached>();
// Summaries hold numbers and digests only; this bounds what a long-lived Studio keeps.
export const CACHE_LIMITS = { entries: 4000, bytes: 8 * 1024 * 1024 };
let cachedBytes = 0;
function remember(key: string, summary: BlockSummary) {
  const bytes = JSON.stringify(summary).length * 2;
  if (bytes > CACHE_LIMITS.bytes) return;
  while (
    cache.size &&
    (cache.size >= CACHE_LIMITS.entries || cachedBytes + bytes > CACHE_LIMITS.bytes)
  ) {
    const [oldest, entry] = cache.entries().next().value!;
    cache.delete(oldest);
    cachedBytes -= entry.bytes;
  }
  cache.set(key, { summary, bytes });
  cachedBytes += bytes;
}
/** Bytes the summary cache holds now. */
export const cacheBytes = () => cachedBytes;

/** Where keyboard input went in a view's recording, in run time. */
export type FieldTrace = {
  inputs: BlockSummary["inputs"];
  /** The focused node from each time on; null when nothing has focus or it is not known. */
  focus: { t: number; id: number | null }[];
  snapshots: number[];
};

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
  const focusChanges: { t: number; id: number | null; blur?: number }[] = [];
  let previousRead = true;
  for (const block of index.blocks) {
    const start = block.t.first + offset,
      end = block.t.last + offset;
    const summary = await (async () => {
      if (!windows.some((w) => start <= w.end && end >= w.start)) return null;
      const key = `${options.key}|${block.path}|${block.sha256}`;
      const cached = cache.get(key)?.summary;
      if (cached) return cached;
      if (block.rawBytes > budget.bytes) {
        unread.push({ start, end });
        return null;
      }
      budget.bytes -= block.rawBytes;
      try {
        const fresh = summarizeRows(await options.read(block));
        remember(key, fresh);
        return fresh;
      } catch {
        unread.push({ start, end });
        return null;
      }
    })();
    if (!summary) {
      previousRead = false;
      continue;
    }
    // After a block it did not read, which node has focus is not known until the next Focus.
    if (!previousRead) focusChanges.push({ t: block.t.first, id: null });
    previousRead = true;
    summaries.push(summary);
    for (const t of summary.snapshots) focusChanges.push({ t, id: null });
    focusChanges.push(...summary.focus);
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
  const focus: FieldTrace["focus"] = [];
  let focused: number | null = null;
  // A stable sort keeps a snapshot ahead of the Focus recorded at the same time after it.
  for (const change of focusChanges.sort((a, b) => a.t - b.t)) {
    // Blur of a node that no longer has focus (focus moved on first) changes nothing.
    if (change.blur !== undefined && change.blur !== focused) continue;
    focused = change.id;
    focus.push({ t: change.t + offset, id: change.id });
  }
  return {
    busy: [...busy, ...unread],
    trace: {
      inputs: shift(summaries.flatMap((s) => s.inputs)).sort((a, b) => a.t - b.t),
      focus,
      snapshots: summaries.flatMap((s) => s.snapshots).map((t) => t + offset),
    } satisfies FieldTrace,
    unread,
  };
}

/**
 * Whether a typed value may be shown as text. The recording must show that, while the action ran,
 * keys reached exactly one field, that field had focus, and its value then was the typed value in
 * plain text. rrweb records password fields as asterisks whatever their name, so their values
 * never match. Fields a page script filled without focus (a copy of a password, say) do not count
 * as the typed field, and a value it never saw, or saw in more than one field, stays hidden. Text
 * shown this way is already visible in the replay itself.
 */
export function typedValueVisible(
  value: string,
  trace: FieldTrace,
  window: { start: number; end: number }
) {
  const typed = value.trim();
  if (!typed || MASKED_INPUT.test(typed)) return false;
  const focusedAt = (t: number) => trace.focus.findLast((f) => f.t <= t)?.id ?? null;
  // Node ids start over in each rebuilt document.
  const field = (i: { t: number; id: number }) =>
    `${trace.snapshots.filter((s) => s <= i.t).length}:${i.id}`;
  const typedInto = trace.inputs.filter(
    (i) => i.t >= window.start && i.t <= window.end && focusedAt(i.t) === i.id
  );
  if (new Set(typedInto.map(field)).size !== 1) return false;
  const last = typedInto.at(-1)!;
  return !last.masked && last.value === digest(typed);
}
