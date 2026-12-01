import type { ReplayEvent, ReplayIndex, ReplayManifest } from "@corvo/qa-engine/protocol";
import type { CursorPoint, ViewTimeline } from "./multi-view";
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

export function replayCursorPoints(view: ReplayView, previous?: CursorPoint): CursorPoint[] {
  const native = Object.values(view.blocks)
    .flat()
    .flatMap((row): CursorPoint[] => {
      const data = row.event.data;
      if (row.event.type !== 3 || !data || typeof data !== "object" || Array.isArray(data))
        return [];
      const t = runTime(view, row);
      // rrweb records mouse, touch and drag positions in timestamped batches.
      if ([1, 6, 12].some((source) => source === data.source) && Array.isArray(data.positions))
        return data.positions.flatMap((p) =>
          p &&
          typeof p === "object" &&
          !Array.isArray(p) &&
          typeof p.x === "number" &&
          typeof p.y === "number" &&
          typeof p.timeOffset === "number"
            ? [{ t: t + p.timeOffset, x: p.x, y: p.y, click: false }]
            : []
        );
      // Focus and blur have synthetic coordinates. Scroll events contain scroll offsets.
      if (
        data.source === 2 &&
        [0, 1, 2, 3, 4, 7, 9].some((type) => type === data.type) &&
        typeof data.x === "number" &&
        typeof data.y === "number"
      )
        return [
          {
            t,
            x: data.x,
            y: data.y,
            click: data.type === 2 || data.type === 4 || data.type === 7,
          },
        ];
      return [];
    })
    .sort((a, b) => a.t - b.t);
  let nearby = 0;
  const semantic = [...(view.timeline?.cursors ?? [])]
    .sort((a, b) => a.t - b.t)
    .filter((p) => {
      while (nearby < native.length && native[nearby].t < p.t - 250) nearby++;
      return !p.click || nearby === native.length || native[nearby].t > p.t;
    });
  return [...(previous ? [previous] : []), ...semantic, ...native].sort((a, b) => a.t - b.t);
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
