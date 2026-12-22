import { FileRunReader } from "@corvo/qa-inspect/server";
import { projectStatus } from "@corvo/qa-inspect";
import { decodeCursor, type RunsQuery } from "./runs-query";
import type { RunRow, RunsData } from "./runs-types";

export async function readRuns(
  root: string,
  query: RunsQuery,
  timeZone: string,
  timeZoneFallback: boolean
): Promise<RunsData> {
  const since = query.date
    ? (query.since ?? Math.max(0, Date.now() - Number.parseInt(query.date) * 86400000))
    : null;
  const reader = new FileRunReader(root);
  const records: Awaited<ReturnType<typeof reader.listRuns>>["runs"] = [];
  let cursor: { startedAt: number; id: string } | undefined;
  let skipped = 0;
  do {
    const page = await reader.listRuns({ limit: 1000, cursor });
    records.push(...page.runs);
    skipped = page.skipped;
    cursor = page.nextCursor ?? undefined;
    if (cursor && records.length >= 10000) throw new Error("Run scan limit reached");
  } while (cursor);
  const rows: RunRow[] = records.map(({ run, result, exploration, executionSnapshot, target }) => ({
    id: run.id,
    flow: run.flow || "Unnamed flow",
    startedAt: run.startedAt,
    timeZone:
      executionSnapshot.status === "recorded"
        ? executionSnapshot.snapshot.timeZone.value
        : timeZone,
    status: projectStatus({ exploration: exploration?.stop, verdict: result?.verdict }),
    target,
    duration: exploration
      ? Math.max(0, exploration.finishedAt - run.startedAt)
      : result && result.finishedAt >= run.startedAt
        ? result.finishedAt - run.startedAt
        : null,
    usage: null,
  }));
  const after = query.cursor ? decodeCursor(query.cursor) : null;
  const selected = rows.filter(
    (row) =>
      (!query.q ||
        [row.flow, row.id].some((value) => value.toLowerCase().includes(query.q.toLowerCase()))) &&
      (!query.flow || row.flow === query.flow) &&
      (!query.missingTarget || row.target === null) &&
      (!query.target || row.target === query.target) &&
      (!query.result || row.status.status === query.result) &&
      (since === null || row.startedAt >= since) &&
      (!after ||
        row.startedAt < after.startedAt ||
        (row.startedAt === after.startedAt && row.id.localeCompare(after.id) > 0))
  );
  const page = selected.slice(0, 20);
  // Filter and paginate metadata first; hydrate only the visible page, never recordings.
  // Sequential reads bound memory even when each committed log reaches the reader limit.
  const byId = new Map(records.map((record) => [record.run.id, record]));
  for (const row of page) {
    if (!byId.get(row.id)?.eventIndex.bytes) continue;
    try {
      const { projection } = await reader.readRun(row.id);
      row.usage = projection.usage;
      row.usageBreakdown = projection.usageBreakdown;
      row.healed = projection.heals.some((heal) => heal.outcome === "passed");
      row.modelAccess = projection.modelAccess;
      row.healCount = projection.heals.length;
    } catch {
      row.evidenceUnavailable = true;
    }
  }
  const last = page.at(-1);
  return {
    since,
    rows: page,
    nextCursor:
      selected.length > 20 && last
        ? JSON.stringify({ startedAt: last.startedAt, id: last.id })
        : null,
    skipped,
    flows: [...new Set(rows.map((row) => row.flow))].sort(),
    hasMissingTarget: rows.some((row) => row.target === null),
    targets: [...new Set(rows.flatMap((row) => (row.target ? [row.target] : [])))].sort(),
    timeZone,
    timeZoneFallback,
  };
}
