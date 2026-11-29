import type { ReplayEvent, ReplayIndex, ReplayManifest } from "@corvo/qa-engine/protocol";
import type { ViewTimeline } from "./multi-view";
export * from "./multi-view";

export interface ReplayView {
  timeline?: ViewTimeline;
  index: ReplayIndex;
  blocks: Record<string, ReplayEvent[]>;
  offset: number;
  viewport: { width: number; height: number };
}
export interface ReplayBundle {
  manifest: ReplayManifest | null;
  views: ReplayView[];
  warnings: string[];
}

export function runTime(view: ReplayView, row: ReplayEvent): number {
  const calibration = view.index.calibrations.findLast((entry) => entry.seq <= row.seq);
  return (
    view.offset +
    (calibration ? row.event.timestamp - calibration.browserTime + calibration.t : row.t)
  );
}

export function replayWindow(view: ReplayView, t: number, playing = false) {
  const checkpoints = view.index.checkpoints.filter((checkpoint) => {
    const row = view.blocks[checkpoint.snapshot.block]?.find(
      (row) => row.seq === checkpoint.snapshot.seq
    );
    return row && runTime(view, row) <= t;
  });
  const checkpoint = checkpoints.at(-1);
  if (!checkpoint) return [];
  const first = view.index.blocks.findIndex((block) => block.path === checkpoint.meta.block);
  const rows: ReplayEvent[] = [];
  for (const block of view.index.blocks.slice(first)) {
    const entries = view.blocks[block.path] ?? [];
    rows.push(...entries.filter((row) => row.seq >= checkpoint.meta.seq));
    if (!playing && entries.some((row) => runTime(view, row) >= t)) break;
  }
  return rows.map((row) => ({ ...row.event, timestamp: Math.max(0, runTime(view, row)) }));
}

export { replaySelection, REPLAY_BUDGET } from "./selection";
