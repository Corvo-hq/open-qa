import type { RunRow, RunsData } from "./runs-types";

function rowKey(row: RunRow) {
  return JSON.stringify([
    row.id,
    row.flow,
    row.startedAt,
    row.timeZone,
    row.target,
    row.duration,
    row.usage,
    row.usageBreakdown,
    row.healed,
    row.healCount,
    row.modelAccess,
    row.evidenceUnavailable,
    row.status.status,
    row.status.sources.verdict,
  ]);
}
export function changedRuns(previous: RunsData, next: RunsData) {
  const before = new Map(previous.rows.map((row) => [row.id, rowKey(row)]));
  // A new row can push an old row beyond the loaded page boundary. Count the
  // arriving/changed record once; row IDs below still detect actual removals.
  return next.rows.filter((row) => before.get(row.id) !== rowKey(row)).length;
}
export function sameRuns(previous: RunsData, next: RunsData) {
  return (
    changedRuns(previous, next) === 0 &&
    JSON.stringify([
      previous.rows.map((row) => row.id),
      previous.nextCursor,
      previous.skipped,
      previous.flows,
      previous.targets,
      previous.timeZone,
      previous.timeZoneFallback,
    ]) ===
      JSON.stringify([
        next.rows.map((row) => row.id),
        next.nextCursor,
        next.skipped,
        next.flows,
        next.targets,
        next.timeZone,
        next.timeZoneFallback,
      ])
  );
}
