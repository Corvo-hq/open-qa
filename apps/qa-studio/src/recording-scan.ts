import { createHash } from "node:crypto";
import type { ReplayEvent, ReplayIndex, ReplayManifest, RunEvent } from "@corvo/qa-engine/protocol";
import { sensitiveField } from "@corvo/qa-replay";

type Span = { start: number; end: number };
/** What a recording shows about keyboard input, in recorded order. */
export type KeyEvent = { t: number } & (
  | { kind: "document" } // Full snapshot: the document is rebuilt and node ids start over.
  | { kind: "focus"; id: number }
  | { kind: "blur"; id: number }
  // A form field, or a change that made one sensitive. Its attributes are not kept.
  | { kind: "field"; id: number; sensitive: boolean }
  // A field's whole value. Password fields record as asterisks (`masked`).
  | { kind: "input"; id: number; masked: boolean; value: string }
);
/**
 * What a recording block shows happening, in stage time. Small enough to cache per block, and it
 * keeps no recorded text: field values and page addresses are stored only as short digests.
 */
export type BlockSummary = {
  /** Merged spans where the page visibly changed or the pointer moved. */
  busy: Span[];
  /** Digests of page addresses from rrweb Meta rows; a new address means the page navigated. */
  pages: { t: number; href: string }[];
  keys: KeyEvent[];
  /** When `keys` reached its limit and stopped; null when it holds everything. */
  truncatedAt: number | null;
};

// Mutation, pointer, scroll, viewport, input, touch, media, style, canvas, drag and selection
// changes are visible. Font loading (10) and console logs (11) are not.
const QUIET_SOURCES = new Set([10, 11]);
const MERGE_MS = 500;
export const MAX_KEY_EVENTS = 2000;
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

/** Form fields in a serialized rrweb node and everything below it. */
function fieldsIn(root: unknown) {
  const fields: { id: number; sensitive: boolean }[] = [];
  const stack = [root];
  while (stack.length) {
    const node = record(stack.pop());
    if (!node) continue;
    if (Array.isArray(node.childNodes)) stack.push(...node.childNodes);
    if (typeof node.id !== "number" || typeof node.tagName !== "string") continue;
    if (/^(?:input|textarea|select)$/i.test(node.tagName))
      fields.push({ id: node.id, sensitive: sensitiveField(record(node.attributes) ?? {}) });
  }
  return fields;
}

export function summarizeRows(rows: readonly ReplayEvent[]): BlockSummary {
  const summary: BlockSummary = { busy: [], pages: [], keys: [], truncatedAt: null };
  const { busy, keys } = summary;
  const add = (event: KeyEvent) => {
    if (summary.truncatedAt !== null) return;
    if (keys.length < MAX_KEY_EVENTS) keys.push(event);
    else summary.truncatedAt = event.t;
  };
  for (const row of rows) {
    const { t } = row;
    const data = record(row.event.data);
    if (row.event.type === 4 && data && typeof data.href === "string")
      summary.pages.push({ t, href: digest(data.href) });
    if (row.event.type === 2) {
      add({ t, kind: "document" });
      for (const field of fieldsIn(data?.node)) add({ t, kind: "field", ...field });
    }
    if (row.event.type !== 3 || !data || !visible(data)) continue;
    const last = busy.at(-1);
    if (last && t - last.end <= MERGE_MS) last.end = Math.max(last.end, t);
    else busy.push({ start: t, end: t });
    if (data.source === 0) {
      for (const added of Array.isArray(data.adds) ? data.adds : [])
        for (const field of fieldsIn(record(added)?.node)) add({ t, kind: "field", ...field });
      for (const item of Array.isArray(data.attributes) ? data.attributes : []) {
        const change = record(item);
        // Mutations list only what changed, so one can mark a field sensitive but never clear it.
        if (typeof change?.id === "number" && sensitiveField(record(change.attributes) ?? {}))
          add({ t, kind: "field", id: change.id, sensitive: true });
      }
    }
    if (typeof data.id !== "number") continue;
    if (data.source === 2 && (data.type === 5 || data.type === 6))
      add({ t, kind: data.type === 5 ? "focus" : "blur", id: data.id });
    if (data.source === 5 && typeof data.text === "string") {
      const text = data.text.trim();
      add({ t, kind: "input", id: data.id, masked: MASKED_INPUT.test(text), value: digest(text) });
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

// Two requests that miss the same block share one read, so it is decoded and counted once.
const reading = new Map<string, Promise<BlockSummary>>();
function readSummary(key: string, read: () => Promise<readonly ReplayEvent[]>) {
  const pending = reading.get(key);
  if (pending) return pending;
  const work = (async () => {
    try {
      const summary = summarizeRows(await read());
      remember(key, summary);
      return summary;
    } finally {
      reading.delete(key);
    }
  })();
  reading.set(key, work);
  return work;
}

/** Where keyboard input went in a view's recording, in run time. */
export type FieldTrace = {
  inputs: {
    t: number;
    /** One field of one document; node ids alone repeat in every rebuilt document. */
    field: string;
    /** Whether the field had keyboard focus when it took this value. */
    focused: boolean;
    /** From the field's attributes; null when the recording did not show the field itself. */
    sensitive: boolean | null;
    masked: boolean;
    value: string;
  }[];
  /** Times the trace cannot speak for: blocks not read, truncated summaries, missing blocks. */
  incomplete: Span[];
};

const overlaps = (a: Span, b: Span) => a.start <= b.end && a.end >= b.start;

/**
 * Summaries of the blocks of one view that overlap the idle `gaps` and `typed` windows (run time).
 * Blocks are immutable, so summaries are cached by content hash. Blocks it could not read within
 * budget count as busy, so their time is never shortened, and as incomplete, so nothing typed then
 * is shown. For typed windows it reads on from the snapshot before, which describes the fields.
 */
export async function scanView(options: {
  key: string;
  index: Pick<ReplayIndex, "blocks">;
  offset: number;
  gaps: readonly Span[];
  typed: readonly Span[];
  budget: { bytes: number };
  read: (block: Block) => Promise<readonly ReplayEvent[]>;
}) {
  const { index, offset, gaps, typed, budget } = options;
  const { blocks } = index;
  const span = (block: Block) => ({
    start: block.t.first + offset,
    end: block.t.last + offset,
  });
  const needed = new Set<number>();
  blocks.forEach((block, i) => {
    if (gaps.some((w) => overlaps(span(block), w))) needed.add(i);
    if (!typed.some((w) => overlaps(span(block), w))) return;
    const snapshot = blocks.findIndex((b) => b.path === block.checkpoint?.snapshot.block);
    for (let n = snapshot < 0 ? i : Math.min(snapshot, i); n <= i; n++) needed.add(n);
  });

  const busy: Span[] = [];
  const pages: { t: number; href: string }[] = [];
  const incomplete: Span[] = [];
  const inputs: Omit<FieldTrace["inputs"][number], "sensitive">[] = [];
  const sensitive = new Map<string, boolean>();
  let focused: number | null = null;
  let document = 0;
  // Focus and fields carry over from a block only when the next one follows it with nothing lost.
  let known = false;
  for (const [i, block] of blocks.entries()) {
    const previous = blocks[i - 1];
    if (previous && block.seq.first !== previous.seq.last + 1) {
      known = false;
      incomplete.push({ start: span(previous).end, end: span(block).start });
    }
    if (!needed.has(i)) {
      known = false;
      continue;
    }
    const key = `${options.key}|${block.path}|${block.sha256}`;
    let summary = cache.get(key)?.summary;
    if (!summary && (reading.has(key) || block.rawBytes <= budget.bytes)) {
      if (!reading.has(key)) budget.bytes -= block.rawBytes;
      summary = await readSummary(key, () => options.read(block)).catch(() => undefined);
    }
    if (!summary) {
      known = false;
      busy.push(span(block));
      incomplete.push(span(block));
      continue;
    }
    if (!known) {
      document++;
      focused = null;
    }
    known = summary.truncatedAt === null;
    if (summary.truncatedAt !== null)
      incomplete.push({ start: summary.truncatedAt + offset, end: span(block).end });
    busy.push(...summary.busy.map((b) => ({ start: b.start + offset, end: b.end + offset })));
    pages.push(...summary.pages);
    for (const event of summary.keys) {
      if (event.kind === "document") {
        document++;
        focused = null;
        continue;
      }
      const field = `${document}:${event.id}`;
      if (event.kind === "focus") focused = event.id;
      // Blur of a node that no longer has focus (focus moved on first) changes nothing.
      else if (event.kind === "blur") focused = focused === event.id ? null : focused;
      else if (event.kind === "field")
        sensitive.set(field, event.sensitive || (sensitive.get(field) ?? false));
      else
        inputs.push({
          t: event.t + offset,
          field,
          focused: focused === event.id,
          masked: event.masked,
          value: event.value,
        });
    }
  }
  // A page address that differs from the previous one is a navigation: the page changed.
  for (let i = 1; i < pages.length; i++)
    if (pages[i].href !== pages[i - 1].href)
      busy.push({ start: pages[i].t + offset, end: pages[i].t + offset });
  return {
    busy,
    trace: {
      // Looked up last, so a field that turned sensitive at any time counts as sensitive.
      inputs: inputs.map((i) => ({ ...i, sensitive: sensitive.get(i.field) ?? null })),
      incomplete,
    } satisfies FieldTrace,
  };
}

/**
 * Stage time spans in which a view's recording is known, or may be, missing events: what the
 * manifest reports, stretches between a stop and the next start, and time after the last saved
 * block of a recording that was not stopped (it may still be running).
 */
export function recordingHoles(
  view: ReplayManifest["views"][number],
  { blocks }: Pick<ReplayIndex, "blocks">,
  stageEvents: readonly RunEvent[]
): Span[] {
  const holes: Span[] = [];
  view.segments.forEach((segment, i) => {
    // Canvases hold no form fields; everything else can hide input.
    const missing = segment.missing.filter((reason) => reason !== "canvas");
    if (!missing.length) return;
    // These two lose only what came after the segment's last event.
    const tail = missing.every((r) => r === "unflushed-tail" || r === "page-crash");
    const next = view.segments[i + 1];
    const from = tail
      ? blocks.findLast((b) => b.seq.last <= segment.lastSeq)?.t.last
      : blocks.find((b) => b.seq.last >= segment.firstSeq)?.t.first;
    const to = next && blocks.find((b) => b.seq.first >= next.firstSeq)?.t.first;
    holes.push({ start: from ?? 0, end: to ?? Infinity });
  });
  let stopped: number | null = null;
  for (const e of stageEvents) {
    if (e.kind === "record_stopped" && e.view === view.view) stopped = e.t;
    if (e.kind !== "record_started" || e.view !== view.view) continue;
    if (stopped !== null) holes.push({ start: stopped, end: e.t });
    stopped = null;
  }
  if (stopped === null) holes.push({ start: blocks.at(-1)?.t.last ?? 0, end: Infinity });
  return holes;
}

/**
 * Whether a typed value may be shown as text. The rule is deliberately narrow; anything it cannot
 * prove stays masked. While the action ran:
 * - the recording is complete: no span in `trace.incomplete` touches the window;
 * - keys reached exactly one field, which had focus, and no `others` (other typing actions on the
 *   view, when they ran) can explain them;
 * - no field that took a value then is a password field, sensitive by its attributes or unknown,
 *   which also covers a page copying a secret into, or out of, a plain field;
 * - the field's last value is the typed value. Both sides are compared whole, ignoring only
 *   whitespace at their start and end.
 */
export function typedValueVisible(
  value: string,
  trace: FieldTrace,
  window: Span,
  others: readonly Span[] = []
) {
  const typed = value.trim();
  if (!typed || MASKED_INPUT.test(typed)) return false;
  if (trace.incomplete.some((span) => overlaps(span, window))) return false;
  const inputs = trace.inputs.filter((i) => i.t >= window.start && i.t <= window.end);
  if (inputs.some((i) => i.masked || i.sensitive !== false)) return false;
  const typedInto = inputs.filter((i) => i.focused);
  if (new Set(typedInto.map((i) => i.field)).size !== 1) return false;
  if (typedInto.some((i) => others.some((o) => o.start <= i.t && i.t <= o.end))) return false;
  return typedInto.at(-1)!.value === digest(typed);
}
