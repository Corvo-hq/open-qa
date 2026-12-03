"use client";
import { useSearchParams } from "next/navigation";
import Link from "@/ui/link";
import { PageHeader } from "@/ui/kit/page-header";
import { SearchField } from "@/ui/kit/search-field";
import { FilterChip } from "@/ui/kit/filter-chip";
import { FilterSheet, type FilterSheetFilter } from "@/ui/kit/filter-sheet";
import { EmptyState } from "@/ui/kit/empty-state";
import { LoadError } from "@/ui/kit/load-error";
import { Button } from "@/ui/components/button";
import { QA_STATUS } from "@corvo/qa-inspect/vocabulary";
import { useRuns } from "./use-runs";
import { parseRunsQuery, runsSearch, RUN_DATES, RUN_RESULTS, type RunsQuery } from "./runs-query";
import { RunsList } from "./runs-list";
import { studioUrl } from "./urls";
import { changedRuns } from "./runs-compare";

export function RunsPage({ projectId }: { projectId: string }) {
  const params = useSearchParams();
  let query: RunsQuery;
  try {
    query = parseRunsQuery(new URLSearchParams(params));
  } catch {
    return (
      <>
        <PageHeader title="Runs" />
        <EmptyState
          title="Invalid filters."
          hint="Clear filters to browse recorded runs."
          action={
            <Link
              href={studioUrl(projectId, "runs")}
              className="text-body text-fg inline-flex min-h-11 items-center underline"
            >
              Clear filters
            </Link>
          }
        />
      </>
    );
  }
  return <RunsContent projectId={projectId} query={query} />;
}
function RunsContent({ projectId, query }: { projectId: string; query: RunsQuery }) {
  const runs = useRuns(projectId, query);
  const data = runs.current?.data;
  const filtered = Boolean(
    query.q || query.flow || query.target || query.missingTarget || query.result || query.date
  );
  function change(key: keyof RunsQuery, value: string | null) {
    const next = { ...query, [key]: value ?? "", cursor: undefined };
    if (key === "target") {
      next.target = value?.startsWith("name:") ? value.slice(5) : "";
      next.missingTarget = value === "absent" ? "1" : undefined;
    }
    const search = runsSearch(next);
    window.history.replaceState(
      null,
      "",
      `${studioUrl(projectId, "runs")}${search ? `?${search}` : ""}`
    );
  }
  function clear() {
    window.history.replaceState(null, "", studioUrl(projectId, "runs"));
  }
  const options = (values: string[], selected: string) =>
    [...new Set([...values, ...(selected ? [selected] : [])])].map((value) => ({
      value,
      label: value,
    }));
  const filters: FilterSheetFilter<"flow" | "target" | "result" | "date">[] = [
    {
      key: "target",
      name: "Test environment",
      value: query.missingTarget ? "absent" : query.target ? "name:" + query.target : null,
      options: [
        ...options(data?.targets ?? [], query.target).map((item) => ({
          ...item,
          value: "name:" + item.value,
        })),
        ...(data?.hasMissingTarget || query.missingTarget
          ? [{ value: "absent", label: "Not recorded" }]
          : []),
      ],
    },
    {
      key: "result",
      name: "Result",
      value: query.result || null,
      options: RUN_RESULTS.map((value) => ({ value, label: QA_STATUS[value].word })),
    },
    { key: "date", name: "Date", value: query.date || null, options: RUN_DATES },
  ];
  const changed = runs.pending && data ? changedRuns(data, runs.pending.data) : 0;
  return (
    <>
      <PageHeader title="Runs" status="Recorded test executions" />
      <div className="border-hairline flex flex-wrap items-center gap-3 border-b pb-4">
        <SearchField
          name="q"
          label="Search runs"
          placeholder="Search by flow or run ID"
          value={query.q}
          onChange={(event) => change("q", event.target.value)}
          className="max-md:w-full"
        />
        <div className="hidden flex-wrap items-center gap-2 md:flex">
          {filters.map((filter) => (
            <FilterChip
              key={filter.key}
              name={filter.name}
              value={filter.value}
              options={filter.options}
              menuLabel={`Filter by ${filter.name.toLowerCase()}`}
              onChange={(value) => change(filter.key, value)}
            />
          ))}
        </div>
        {query.flow && (
          <Button variant="secondary" onClick={() => change("flow", null)}>
            Flow: {query.flow} ×
          </Button>
        )}
        <FilterSheet
          filters={filters}
          onChange={change}
          onClear={() => {
            const search = runsSearch({
              ...query,
              flow: "",
              target: "",
              missingTarget: undefined,
              result: "",
              date: "",
              cursor: undefined,
            });
            window.history.replaceState(
              null,
              "",
              `${studioUrl(projectId, "runs")}${search ? `?${search}` : ""}`
            );
          }}
          show="Show runs"
          className="md:hidden"
        />
        {filtered && (
          <Button variant="ghost" className="min-h-11" onClick={clear}>
            Clear filters
          </Button>
        )}
        <div aria-live="polite" className="ml-auto">
          <Button
            id="runs-refresh"
            variant={runs.pending ? "secondary" : "ghost"}
            className="min-h-11"
            disabled={runs.busy || runs.error === "session"}
            onClick={runs.pending ? runs.apply : runs.refresh}
          >
            {runs.pending
              ? `Show ${Math.max(1, changed)} ${changed > 1 ? "updates" : "update"}`
              : "Refresh"}
          </Button>
        </div>
      </div>
      <div aria-live="polite" className="text-small text-fg-2">
        {runs.error === "session" ? (
          <p role="alert" className="py-4">
            Session expired. Open the new URL from the CLI.
          </p>
        ) : (
          runs.error === "refresh" && (
            <div role="status" className="py-4">
              <p>Couldn&apos;t refresh runs. Studio is unavailable.</p>
              <p>Showing data from {runs.current?.capturedAt}.</p>
              <Button variant="ghost" className="min-h-11" onClick={runs.refresh}>
                Retry refresh
              </Button>
            </div>
          )
        )}
      </div>
      {runs.loading ? (
        <div aria-busy="true" role="status" className="text-body text-fg-2 py-12">
          Loading runs…
        </div>
      ) : runs.error === "initial" ? (
        <LoadError message="Couldn't load runs. Studio is unavailable." onRetry={runs.refresh} />
      ) : (
        data && (
          <>
            {data.hasMissingTarget && !data.targets.length && (
              <p className="text-small text-fg-2 py-3">
                These runs have no recorded test environment.
              </p>
            )}
            {data.skipped > 0 && (
              <p role="status" className="text-small text-fg-2 py-3">
                {data.skipped} unreadable records were omitted. Available runs are shown.
              </p>
            )}
            {!data.rows.length ? (
              <EmptyState
                title={
                  filtered
                    ? "No runs match your filters."
                    : data.skipped
                      ? "No readable runs."
                      : "No runs yet."
                }
                hint={
                  filtered
                    ? "Try another search or clear filters."
                    : data.skipped
                      ? "Check the recorded data and refresh."
                      : "Run a flow from the CLI."
                }
                action={
                  filtered ? (
                    <Button variant="secondary" className="min-h-11" onClick={clear}>
                      Clear filters
                    </Button>
                  ) : (
                    <Link
                      href={studioUrl(projectId, "flows")}
                      className="text-body text-fg border-control-border hover:bg-surface-2 inline-flex min-h-11 items-center rounded-md border px-4"
                    >
                      Browse flows
                    </Link>
                  )
                }
              />
            ) : (
              <>
                <RunsList projectId={projectId} data={data} capturedAt={runs.current!.capturedAt} />
                <div className="text-small text-fg-3 flex flex-col items-start gap-3 py-6">
                  {runs.error === "more" && (
                    <p role="alert">
                      Couldn&apos;t load more runs. Studio is unavailable. Your loaded runs are
                      still available.
                    </p>
                  )}
                  {data.nextCursor ? (
                    <Button
                      variant="secondary"
                      className="min-h-11"
                      disabled={runs.busy || runs.error === "session"}
                      onClick={runs.more}
                    >
                      {runs.busy
                        ? "Loading runs…"
                        : runs.error === "more"
                          ? "Retry load more"
                          : "Load more"}
                    </Button>
                  ) : (
                    <p>All matching runs loaded.</p>
                  )}
                  <p>
                    Older runs use {data.timeZone}
                    {data.timeZoneFallback ? " (fallback)" : ""}. Recorded runs use their saved time
                    zone. Cost is shown when recorded.
                  </p>
                </div>
              </>
            )}
          </>
        )
      )}
    </>
  );
}
