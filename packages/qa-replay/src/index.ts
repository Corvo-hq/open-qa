import type { ReplayEvent, ReplayIndex, ReplayManifest } from "@corvo/qa-engine/protocol";
import type { ReplayAction } from "./actions";
import type { Press, TrackPoint } from "./cursor";
import { recordingTime, type PlayerClock } from "./alignment";
import type { ViewTimeline } from "./multi-view";
export * from "./alignment";
export * from "./multi-view";
export * from "./actions";
export * from "./cursor";
export * from "./camera";
export * from "./timeline";
export * from "./overlay";
export * from "./image-diff";

export interface ReplayView {
  timeline?: ViewTimeline;
  index: ReplayIndex;
  blocks: Record<string, ReplayEvent[]>;
  offset: number;
  viewport: { width: number; height: number };
  /** Browser actions on this view. Without them, cursor points come from the timeline. */
  actions?: ReplayAction[];
}
export interface ReplayBundle {
  manifest: ReplayManifest | null;
  views: ReplayView[];
  warnings: string[];
  /** What the player's times count, and where they end. */
  clock: PlayerClock;
  duration: number | null;
}

export function runTime(view: ReplayView, row: ReplayEvent): number {
  const { seq, t, event } = row;
  return view.offset + recordingTime(view.index, { seq, t, timestamp: event.timestamp });
}

export interface NativePointer {
  points: TrackPoint[];
  presses: Press[];
  /**
   * Which node had keyboard focus from each time on: rrweb Focus sets it; Blur of that node and a
   * rebuilt document (full snapshot) clear it to null.
   */
  focus: { t: number; id: number | null }[];
}
/** The focused node at run time t, or null when nothing has focus. */
export function focusAt(focus: NativePointer["focus"], t: number) {
  return focus.findLast((f) => f.t <= t)?.id ?? null;
}

/** Real pointer data that rrweb recorded in the loaded blocks, in run time. */
export function nativePointer(view: ReplayView): NativePointer {
  const points: TrackPoint[] = [],
    presses: Press[] = [],
    focus: NativePointer["focus"] = [];
  const changes: { t: number; seq: number; id: number | null; blur?: number }[] = [];
  for (const row of Object.values(view.blocks).flat()) {
    const data = row.event.data;
    // A full snapshot rebuilds the document: the old focused node is gone.
    if (row.event.type === 2) changes.push({ t: runTime(view, row), seq: row.seq, id: null });
    if (row.event.type !== 3 || !data || typeof data !== "object" || Array.isArray(data)) continue;
    const t = runTime(view, row);
    // rrweb records mouse, touch and drag positions in timestamped batches.
    if ([1, 6, 12].some((source) => source === data.source) && Array.isArray(data.positions)) {
      for (const p of data.positions)
        if (
          p &&
          typeof p === "object" &&
          !Array.isArray(p) &&
          typeof p.x === "number" &&
          typeof p.y === "number" &&
          typeof p.timeOffset === "number"
        )
          points.push({ t: t + p.timeOffset, x: p.x, y: p.y, source: "native" });
      continue;
    }
    if (data.source !== 2) continue;
    // Focus has no coordinates; it locates keyboard input on the focused node.
    if (data.type === 5 && typeof data.id === "number")
      changes.push({ t, seq: row.seq, id: data.id });
    if (data.type === 6 && typeof data.id === "number")
      changes.push({ t, seq: row.seq, id: null, blur: data.id });
    // Mouse up, down, click, context menu, double click, touch start and end carry positions.
    if (
      [0, 1, 2, 3, 4, 7, 9].some((type) => type === data.type) &&
      typeof data.x === "number" &&
      typeof data.y === "number"
    ) {
      points.push({ t, x: data.x, y: data.y, source: "native" });
      if (data.type === 2 || data.type === 4 || data.type === 7)
        presses.push({
          t,
          x: data.x,
          y: data.y,
          kind: data.type === 4 ? "dblclick" : "click",
          ...(typeof data.id === "number" && data.id > 0 ? { nodeId: data.id } : {}),
        });
    }
  }
  const order = (a: { t: number }, b: { t: number }) => a.t - b.t;
  let focused: number | null = null;
  for (const change of changes.sort((a, b) => a.t - b.t || a.seq - b.seq)) {
    // Blur of a node that no longer has focus (focus moved on first) changes nothing.
    if (change.blur !== undefined && change.blur !== focused) continue;
    if (change.id === focused) continue;
    focused = change.id;
    focus.push({ t: change.t, id: change.id });
  }
  return { points: points.sort(order), presses: presses.sort(order), focus };
}

function loadedCheckpoints(view: ReplayView) {
  return view.index.checkpoints.flatMap((checkpoint) => {
    const row = view.blocks[checkpoint.snapshot.block]?.find(
      (row) => row.seq === checkpoint.snapshot.seq
    );
    return row ? [{ ...checkpoint, time: runTime(view, row) }] : [];
  });
}

export function replayWindow(
  view: ReplayView,
  t: number,
  playing = false,
  singleCheckpoint = false
) {
  const checkpoints = loadedCheckpoints(view);
  const index = checkpoints.findLastIndex((checkpoint) => checkpoint.time <= t);
  if (index < 0) return [];
  const checkpoint = checkpoints[index];
  const nextMeta = singleCheckpoint ? checkpoints[index + 1]?.meta.seq : undefined;
  const first = view.index.blocks.findIndex((block) => block.path === checkpoint.meta.block);
  const rows: ReplayEvent[] = [];
  for (const block of view.index.blocks.slice(first)) {
    const entries = view.blocks[block.path] ?? [];
    rows.push(
      ...entries.filter(
        (row) => row.seq >= checkpoint.meta.seq && (nextMeta === undefined || row.seq < nextMeta)
      )
    );
    if (!playing && entries.some((row) => runTime(view, row) >= t)) break;
  }
  return rows.map((row) => ({ ...row.event, timestamp: Math.max(0, runTime(view, row)) }));
}

export function checkpointTimes(view: ReplayView) {
  return loadedCheckpoints(view).map((checkpoint) => checkpoint.time);
}

export { replaySelection, REPLAY_BUDGET } from "./selection";
