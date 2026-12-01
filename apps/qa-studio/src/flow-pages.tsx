"use client";
import { FlowExecution } from "./flow-execution";
import { useState, type ReactNode } from "react";
import {
  Check,
  CircleX,
  CircleHelp,
  CircleStop,
  Clock,
  ChevronDown,
  ChevronRight,
  Layers,
} from "lucide-react";
import Link from "@/ui/link";
import { Button } from "@/ui/components/button";
import { PageHeader } from "@/ui/kit/page-header";
import { SearchField } from "@/ui/kit/search-field";
import { EmptyState } from "@/ui/kit/empty-state";
import { StatusPill } from "@/ui/kit/status-pill";
import { RelativeTime } from "@/ui/kit/relative-time";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/ui/kit/tabs";
import { Tag } from "@/ui/kit/tag";
import { PhoneList, PhoneRow } from "@/ui/kit/phone-row";
import { ListRow, TableHeader, ColumnHeader, ROW_COVER } from "@/ui/kit/list-table";
import { Choice, EffectiveSettings } from "./catalog-controls";
import { studioUrl, type LinkQuery } from "./urls";
import type { Catalog, CatalogFlow, FlowHistory } from "./catalog-types";

export type CatalogQuery = Pick<LinkQuery, "q" | "suite" | "tag" | "target" | "tab">;
export function flowTitle(flow: CatalogFlow) {
  return flow.definition?.name ?? (flow.problem ? flow.source : flow.key) ?? "Unreadable flow";
}
const icons = {
  check: Check,
  "circle-x": CircleX,
  "circle-help": CircleHelp,
  "circle-stop": CircleStop,
  clock: Clock,
};
function Result({ run }: { run?: FlowHistory }) {
  return run ? (
    <StatusPill
      tone={run.status.tone}
      icon={icons[run.status.icon as keyof typeof icons] ?? "dot"}
      label={run.status.word}
    />
  ) : (
    <StatusPill tone="neutral" icon="dot" label="Not run" />
  );
}
const lifecycleWords = {
  draft: "Draft",
  review: "In review",
  quarantined: "Quarantined",
  retired: "Retired",
} as const;
function FlowStatus({ flow }: { flow: CatalogFlow }) {
  const status = flow.definition?.status;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {status && status !== "active" && (
        <StatusPill tone="neutral" icon="dot" label={lifecycleWords[status]} />
      )}
      <Result run={flow.history[0]} />
    </span>
  );
}
export function LifecycleNotice({ source }: { source: Catalog["lifecycle"] }) {
  if (source === "database" || source === undefined) return null;
  return (
    <p role="status" className="text-small text-fg-2 mb-4">
      {source === "files"
        ? "Status not connected to database. Draft labels come from flow files; set QA_DATABASE_URL before starting Studio to show In review, Quarantined and Retired."
        : "Couldn't read status from the database. Draft labels come from flow files."}
    </p>
  );
}
const grid = "grid grid-cols-[minmax(0,1fr)_140px_110px_24px] items-center gap-4";

export function FlowList({
  projectId,
  catalog,
  capturedAt,
  partial,
  query,
  onQuery,
  action,
}: {
  projectId: string;
  catalog: Catalog;
  capturedAt: string;
  partial: boolean;
  query: CatalogQuery;
  onQuery: (query: CatalogQuery) => void;
  action?: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const suites = [...new Set(catalog.flows.map((flow) => flow.suite))].sort();
  const tags = [...new Set(catalog.flows.flatMap((flow) => flow.definition?.tags ?? []))].sort();
  const selectedTarget = catalog.targets.find((target) => target.name === query.target);
  const filtered = Boolean(query.q || query.suite || query.tag || query.target);
  const rows = catalog.flows.filter(
    (flow) =>
      (!query.q ||
        [flowTitle(flow), flow.key, flow.suite, ...(flow.definition?.tags ?? [])].some((value) =>
          value.toLowerCase().includes(query.q!.toLowerCase())
        )) &&
      (!query.suite || flow.suite === query.suite) &&
      (!query.tag || flow.definition?.tags.includes(query.tag)) &&
      (!query.target ||
        (Boolean(flow.definition && selectedTarget) &&
          (!selectedTarget!.prodSafeOnly || flow.definition?.prod === "safe")))
  );
  const update = (key: keyof CatalogQuery, value: string) =>
    onQuery({ ...query, [key]: value || undefined });
  return (
    <>
      <PageHeader title="Flows" status={`${catalog.flows.length} flows`} actions={action} />
      <div className="border-hairline mb-6 space-y-3 border-b pb-4">
        <SearchField
          label="Search flows"
          placeholder="Search flows"
          className="w-full md:w-80"
          value={query.q ?? ""}
          maxLength={256}
          onChange={(event) => update("q", event.target.value)}
        />
        <div className="grid grid-cols-2 gap-3 md:flex md:flex-wrap md:items-end">
          <Choice
            label="Suite"
            all="All suites"
            value={query.suite ?? ""}
            options={suites}
            onChange={(value) => update("suite", value)}
          />
          <Choice
            label="Tag"
            all="All tags"
            value={query.tag ?? ""}
            options={tags}
            onChange={(value) => update("tag", value)}
          />
          <Choice
            label="Eligible environment"
            all="All targets"
            value={query.target ?? ""}
            options={catalog.targets.map((target) => target.name)}
            onChange={(value) => update("target", value)}
          />
          {filtered && (
            <Button variant="ghost" className="min-h-11" onClick={() => onQuery({})}>
              Clear filters
            </Button>
          )}
        </div>
        {query.target && (
          <p className="text-small text-fg-2">
            Target eligibility uses the current production policy. Choose the target when running
            from the CLI.
          </p>
        )}
      </div>
      {catalog.state === "missing" && (
        <p role="status" className="text-body text-fg-2 mb-4">
          Catalog not found. Restore config.yaml to browse current definitions.
        </p>
      )}
      {partial && (
        <p role="status" className="text-small text-fg-2 mb-4">
          Some sources couldn&apos;t be read. Available definitions and recorded history are shown.
        </p>
      )}
      {catalog.state === "available" && <LifecycleNotice source={catalog.lifecycle} />}
      {rows.length === 0 ? (
        <EmptyState
          title={
            filtered
              ? "No flows match your filters."
              : catalog.state === "missing"
                ? "No catalog available."
                : "No flows yet."
          }
          hint={
            filtered ? "Try another search or clear your filters." : "Add a flow in the repository."
          }
          action={
            filtered ? (
              <Button variant="secondary" onClick={() => onQuery({})}>
                Clear filters
              </Button>
            ) : undefined
          }
        />
      ) : (
        suites
          .filter((suite) => rows.some((flow) => flow.suite === suite))
          .map((suite, index) => {
            const group = rows.filter((flow) => flow.suite === suite);
            const open = !collapsed.includes(suite);
            return (
              <section key={suite} className="mb-6" aria-labelledby={`suite-${index}`}>
                <h2 id={`suite-${index}`}>
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={`suite-rows-${index}`}
                    onClick={() =>
                      setCollapsed(
                        open ? [...collapsed, suite] : collapsed.filter((item) => item !== suite)
                      )
                    }
                    className="text-title-s text-fg flex min-h-11 w-full items-center gap-2 text-left font-semibold wrap-anywhere"
                  >
                    {open ? (
                      <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
                    ) : (
                      <ChevronRight aria-hidden="true" className="size-4 shrink-0" />
                    )}
                    {suite}
                    <span className="text-small text-fg-3 ml-1 font-normal">{group.length}</span>
                  </button>
                </h2>
                <div id={`suite-rows-${index}`} hidden={!open}>
                  <div className="hidden md:block" role="table" aria-label={`${suite} flows`}>
                    <TableHeader className={grid}>
                      <ColumnHeader>Name</ColumnHeader>
                      <ColumnHeader>Last result</ColumnHeader>
                      <ColumnHeader>Last run</ColumnHeader>
                      <ColumnHeader>
                        <span className="sr-only">Open</span>
                      </ColumnHeader>
                    </TableHeader>
                    {group.map((flow) => (
                      <ListRow key={flow.id} height={56} className={grid}>
                        <div role="cell" className="min-w-0 py-1">
                          <Link
                            href={studioUrl(projectId, "flows", flow.id, query)}
                            data-row-cover
                            className={`${ROW_COVER} text-body text-fg block font-medium wrap-anywhere`}
                          >
                            {flowTitle(flow)}
                          </Link>
                          <p className="text-small text-fg-3 mt-1 wrap-anywhere">
                            {flow.problem
                              ? "Unreadable definition"
                              : flow.definition
                                ? flow.key
                                : "Definition unavailable"}
                          </p>
                        </div>
                        <div role="cell">
                          <FlowStatus flow={flow} />
                        </div>
                        <div role="cell">
                          {flow.history[0] ? (
                            <RelativeTime
                              value={flow.history[0].startedAt}
                              timeZone={catalog.timeZone}
                              now={new Date(capturedAt)}
                            />
                          ) : (
                            <span className="text-small text-fg-3">Not recorded</span>
                          )}
                        </div>
                        <div role="cell">
                          <ChevronRight aria-hidden="true" className="text-fg-3 size-4" />
                        </div>
                      </ListRow>
                    ))}
                  </div>
                  <PhoneList className="md:hidden">
                    {group.map((flow) => (
                      <PhoneRow
                        key={flow.id}
                        icon={<Layers aria-hidden="true" className="text-fg-3 size-4" />}
                        title={flowTitle(flow)}
                        titleHint={flowTitle(flow)}
                        href={studioUrl(projectId, "flows", flow.id, query)}
                        meta={
                          flow.problem ? (
                            "Unreadable definition"
                          ) : flow.definition ? (
                            <FlowStatus flow={flow} />
                          ) : (
                            "Definition unavailable"
                          )
                        }
                        trailing={<ChevronRight aria-hidden="true" className="text-fg-3 size-4" />}
                      />
                    ))}
                  </PhoneList>
                </div>
              </section>
            );
          })
      )}
    </>
  );
}

export function FlowDetail({
  root,
  enabled,
  projectId,
  flow,
  catalog,
  capturedAt,
  query,
  onQuery,
  action,
}: {
  projectId: string;
  root: string;
  enabled: boolean;
  flow: CatalogFlow | undefined;
  catalog: Catalog;
  capturedAt: string;
  query: CatalogQuery;
  onQuery: (query: CatalogQuery) => void;
  action?: ReactNode;
}) {
  const back = studioUrl(projectId, "flows", undefined, { ...query, tab: undefined });
  if (!flow)
    return (
      <>
        <PageHeader title="Flow not available" back={{ href: back, label: "Flows" }} />
        <EmptyState
          title="This flow is not available."
          hint="It may have been removed or its identifier may have changed."
          action={<Link href={back}>Browse flows</Link>}
        />
      </>
    );
  const definition = flow.definition;
  return (
    <>
      <PageHeader
        title={<span className="wrap-anywhere">{flowTitle(flow)}</span>}
        back={{ href: back, label: "Flows" }}
        actions={
          <>
            {action}
            {definition && flow.source && (
              <FlowExecution
                key={flow.id}
                flowId={flow.id}
                projectId={projectId}
                targets={catalog.targets}
                source={flow.source}
                root={root}
                enabled={enabled}
              />
            )}
          </>
        }
        status={
          <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-2">
            <span>Suite: {flow.suite}</span>
            <FlowStatus flow={flow} />
            {flow.history[0] && (
              <Link
                className="text-fg inline-flex min-h-11 items-center gap-2 underline underline-offset-4"
                href={studioUrl(projectId, "runs", flow.history[0].id)}
              >
                Latest run <ChevronRight aria-hidden="true" className="size-4" />
              </Link>
            )}
          </span>
        }
      />
      {definition && <LifecycleNotice source={catalog.lifecycle} />}
      <Tabs
        value={query.tab === "runs" ? "runs" : "definition"}
        onValueChange={(tab) => onQuery({ ...query, tab })}
      >
        <TabsList aria-label="Flow pages" className="border-hairline mb-6 border-b">
          <TabsTrigger className="max-md:min-h-11" value="definition">
            Definition
          </TabsTrigger>
          <TabsTrigger className="max-md:min-h-11" value="runs" count={flow.history.length}>
            Runs
          </TabsTrigger>
        </TabsList>
        <TabsContent value="definition">
          {!definition ? (
            <EmptyState
              title={flow.problem ? "Couldn't read this flow." : "Definition unavailable."}
              hint={
                flow.problem ??
                "The current definition was removed. Recorded runs remain available in Runs."
              }
            />
          ) : (
            <>
              <p className="text-body mb-4 max-w-180 wrap-anywhere">{definition.story}</p>
              {definition.tagSources.length > 0 && (
                <p className="text-small text-fg-2">
                  Tags from {definition.tagSources[0]}
                  {definition.tagSources.length > 1 &&
                    ". Replaces " + definition.tagSources.slice(1).join(", ")}
                </p>
              )}
              <div className="mb-8 flex flex-wrap gap-2">
                {definition.tags.map((tag) => (
                  <Link
                    key={tag}
                    href={studioUrl(projectId, "flows", undefined, { tag })}
                    aria-label={`Show flows tagged ${tag}`}
                  >
                    <Tag className="h-auto min-h-5 whitespace-normal wrap-anywhere">{tag}</Tag>
                  </Link>
                ))}
              </div>
              <div className="grid gap-10 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <section aria-labelledby="steps-heading">
                  <h2 id="steps-heading" className="text-title-s mb-3 font-semibold">
                    Steps
                  </h2>
                  <>
                    {definition.kind === "program" && (
                      <p className="text-body text-fg-2">
                        Program flow. Steps are recorded during execution. Browsing the definition
                        reads its declarations.
                      </p>
                    )}
                    <ol className="divide-hairline divide-y">
                      {definition.steps.map((step, index) => (
                        <li key={step.id} className="py-4 first:pt-0">
                          <h3
                            id={`step-${index + 1}`}
                            tabIndex={-1}
                            className="text-body scroll-mt-20 font-medium wrap-anywhere"
                          >
                            <a
                              className="inline-flex min-h-11 items-center gap-3"
                              href={`#step-${index + 1}`}
                            >
                              <span className="text-small text-fg-3 tabular-nums">{index + 1}</span>
                              {step.action}
                            </a>
                          </h3>
                          <dl className="text-small text-fg-2 ml-6 space-y-1 wrap-anywhere">
                            <div>
                              <dt className="sr-only">Step ID</dt>
                              <dd>{step.id}</dd>
                            </div>
                            {step.actors.length > 0 && (
                              <div>
                                <dt className="inline">Actors: </dt>
                                <dd className="inline">{step.actors.join(", ")}</dd>
                              </div>
                            )}
                            {step.after.length > 0 && (
                              <div>
                                <dt className="inline">After: </dt>
                                <dd className="inline">{step.after.join(", ")}</dd>
                              </div>
                            )}
                            {step.checks.length > 0 && (
                              <div>
                                <dt className="inline">Checks: </dt>
                                <dd className="inline">{step.checks.join(", ")}</dd>
                              </div>
                            )}
                          </dl>
                        </li>
                      ))}
                    </ol>
                  </>
                </section>
                <section aria-labelledby="actors-heading">
                  <h2 id="actors-heading" className="text-title-s mb-3 font-semibold">
                    Actors and views
                  </h2>
                  <dl className="divide-hairline divide-y">
                    {definition.actors.map((actor) => (
                      <div key={actor.name} className="py-3 first:pt-0">
                        <dt className="text-body font-medium wrap-anywhere">{actor.name}</dt>
                        <dd className="text-small text-fg-2 mt-1 wrap-anywhere">
                          {actor.role}
                          <p className="mt-1">
                            {actor.views.length ? actor.views.join(", ") : "No assigned views"}
                          </p>
                        </dd>
                      </div>
                    ))}
                  </dl>
                  <h3 className="text-body mt-5 font-medium">Views</h3>
                  <dl className="divide-hairline divide-y">
                    {definition.views.map((view) => (
                      <div key={view.name} className="py-3">
                        <dt className="text-body font-medium wrap-anywhere">{view.name}</dt>
                        <dd className="text-small text-fg-2 mt-1 space-y-1 wrap-anywhere">
                          <p>{view.surface}</p>
                          <p>Owner: {view.owner}</p>
                          {view.url && <p>{view.url}</p>}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              </div>
              <section
                className="border-hairline mt-8 border-t pt-6"
                aria-labelledby="effective-heading"
              >
                <h2 id="effective-heading" className="text-title-s mb-2 font-semibold">
                  Effective config
                </h2>
                <p className="text-small text-fg-2">
                  Current definition only. Recorded runs use their execution snapshot.
                </p>
                <EffectiveSettings settings={definition.settings} />
              </section>
            </>
          )}
          {flow.source && (
            <section className="border-hairline mt-6 border-t pt-6">
              <h2 className="text-title-s font-semibold">Source</h2>
              <p className="text-small text-fg-2 mt-2 wrap-anywhere">{flow.source}</p>
            </section>
          )}
        </TabsContent>
        <TabsContent value="runs">
          <p className="text-small text-fg-2 mb-4">
            Recorded history uses each run&apos;s execution snapshot. Current config does not change
            it.
          </p>
          {catalog.historyPartial && (
            <p role="status" className="text-small text-fg-2 mb-4">
              Some recorded runs couldn&apos;t be read.
            </p>
          )}
          {!flow.history.length ? (
            <EmptyState title="No runs yet." hint="Run this flow from the CLI." />
          ) : (
            <ul className="divide-hairline divide-y">
              {flow.history.map((run) => (
                <li key={run.id}>
                  <Link
                    href={studioUrl(projectId, "runs", run.id)}
                    className="hover:bg-surface-2 flex min-h-18 flex-wrap items-center justify-between gap-3 py-4"
                  >
                    <span className="text-body min-w-0 font-medium wrap-anywhere">{run.id}</span>
                    <span className="flex items-center gap-4">
                      <Result run={run} />
                      <RelativeTime
                        value={run.startedAt}
                        timeZone={catalog.timeZone}
                        now={new Date(capturedAt)}
                      />
                      <ChevronRight aria-hidden="true" className="text-fg-3 size-4" />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>
      </Tabs>
    </>
  );
}
