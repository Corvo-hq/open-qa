import type { ReplayIndex } from "@corvo/qa-engine/protocol";
export const REPLAY_BUDGET = 32 * 1024 * 1024;
type SelectionIndex = Pick<ReplayIndex, "calibrations" | "checkpoints"> & {
  blocks: Pick<ReplayIndex["blocks"][number], "path" | "t" | "seq" | "rawBytes" | "timestamp">[];
};
export function replaySelection(
  index: SelectionIndex,
  t: number,
  offset: number,
  playing: boolean
) {
  const stage = t - offset;
  // Use a conservative upper bound: a snapshot can follow its block's metadata.
  // Including the preceding checkpoint avoids choosing a snapshot later than t.
  const upper = (block: SelectionIndex["blocks"][number]) => {
    const calibrations = index.calibrations.filter((c) => c.seq <= block.seq.last);
    const active = calibrations.findLast((c) => c.seq <= block.seq.first);
    const relevant = [
      ...(active ? [active] : []),
      ...calibrations.filter((c) => c.seq > block.seq.first),
    ];
    return relevant.length
      ? Math.max(...relevant.map((c) => block.timestamp.last - c.browserTime + c.t))
      : block.t.last;
  };
  const checkpoint =
    index.checkpoints.findLast((p) => {
      const block = index.blocks.find((b) => b.path === p.snapshot.block);
      return block && upper(block) <= stage;
    }) ?? index.checkpoints[0];
  if (!checkpoint) return [];
  const first = index.blocks.findIndex((b) => b.path === checkpoint.meta.block);
  if (first < 0) throw new Error("Recording unavailable");
  const through = index.blocks.findIndex((b, n) => n >= first && upper(b) >= stage);
  const last = Math.min(
    index.blocks.length - 1,
    (through < 0 ? index.blocks.length - 1 : Math.max(first, through)) + (playing ? 1 : 0)
  );
  const selected = index.blocks.slice(first, last + 1);
  if (selected.reduce((n, b) => n + b.rawBytes, 0) > REPLAY_BUDGET)
    throw new Error("Recording too large");
  return selected.map((_, n) => n + first);
}
