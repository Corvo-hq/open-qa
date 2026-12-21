"use client";
import { useState, type ReactNode } from "react";
import {
  Check,
  Circle,
  CircleAlert,
  CircleHelp,
  CircleStop,
  CircleX,
  Clock,
  type LucideIcon,
} from "lucide-react";
import { QA_STATUS } from "@corvo/qa-inspect/vocabulary";
import { Button } from "@/ui/components/button";
import Link from "@/ui/link";
import { PageHeader } from "@/ui/kit/page-header";
import { StatusPill, type PillTone } from "@/ui/kit/status-pill";
import { SectionLayout } from "@/ui/shell/section-layout";
import { cn } from "@/ui/utils";
import { formatTimeOrDateTime, formatZoned } from "@/ui/lib/format-time";
import { ReadBoundary } from "./read-boundary";
import { settingsItems } from "./settings-nav";
import { studioUrl } from "./urls";
import type { ReadResult } from "./port";
import type {
  Budget,
  BudgetLimit,
  Inventory,
  PoolCheck,
  ResourceHealth,
  ResourceHolder,
  ResourcePool,
  ResourceRow,
  ResourceState,
  Resources,
  RunRef,
  WaitHolder,
  WaitingRun,
  WaitNeed,
} from "./resources-types";

const STATES: Record<
  ResourceState,
  { word: string; tone: PillTone; icon: LucideIcon | "dot"; hint: string }
> = {
  available: {
    word: "Available",
    tone: "neutral",
    icon: Circle,
    hint: "No run holds this resource.",
  },
  leased: {
    word: "Leased",
    tone: "info",
    icon: "dot",
    hint: "A run holds this resource until it releases it or the lease expires.",
  },
  expired: {
    word: "Expired",
    tone: "warning",
    icon: Clock,
    hint: "The lease is past its expiry but was not released. The next lease frees a local lock; a database lease is quarantined for recovery.",
  },
  orphaned: {
    word: "Holder exited",
    tone: "warning",
    icon: CircleAlert,
    hint: "The process that took this lock on this machine has exited without releasing it. The lock frees when the lease expires.",
  },
  quarantined: {
    word: "Needs recovery",
    tone: "danger",
    icon: CircleX,
    hint: "This database lease expired and was quarantined. Recover it with the trusted maintenance flow before it can be leased again.",
  },
  unknown: {
    word: "Owner unknown",
    tone: "neutral",
    icon: CircleHelp,
    hint: "A lock exists without readable owner details, usually an interrupted lease. The next local lease clears it.",
  },
};
const RUN_ICONS: Record<string, LucideIcon | "dot"> = {
  passed: Check,
  failed: CircleX,
  error: CircleX,
  canceled: CircleStop,
};
/** Resources that need a look sort first, so one page answers most questions. */
const PAGE_SIZE = 25;
type Clock = { timeZone: string; now: Date };

function When({ value, timeZone, now }: { value: number | string } & Clock) {
  return (
    <time dateTime={new Date(value).toISOString()} title={formatZoned(value, { timeZone, now })}>
      {formatTimeOrDateTime(value, { timeZone, now })}
    </time>
  );
}
function kindLabel(kind: string) {
  return kind === "named" ? "Named resources" : kind;
}
function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}
/** "under a minute", "12 min", "2 h 5 min". */
function duration(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
function usd(value: number) {
  return `$${value.toFixed(value > 0 && value < 0.01 ? 4 : 2)}`;
}

export function ResourcesPage({
  projectId,
  result,
  onRetry,
  pending,
  action,
}: {
  projectId: string;
  result: ReadResult<Resources>;
  onRetry: () => void;
  pending: boolean;
  action?: ReactNode;
}) {
  return (
    <>
      <PageHeader title="Resources" status="Local, read only" actions={action} />
      <SectionLayout label="Settings pages" items={settingsItems(projectId, "resources")}>
        <ReadBoundary
          result={result}
          label="resources"
          failureDetail="Check config.yaml in the repository. Linked files are not followed."
          onRetry={onRetry}
          pending={pending}
        >
          {(data, capturedAt, partial) => (
            <ResourcesContent
              projectId={projectId}
              data={data}
              now={new Date(capturedAt)}
              partial={partial}
            />
          )}
        </ReadBoundary>
      </SectionLayout>
    </>
  );
}

function ResourcesContent({
  projectId,
  data,
  now,
  partial,
}: {
  projectId: string;
  data: Resources;
  now: Date;
  partial: boolean;
}) {
  const clock = { timeZone: data.timeZone, now };
  return (
    <>
      <div className="border-hairline text-small text-fg-2 mb-6 border-b pb-5 wrap-anywhere">
        <p>
          Checked <When value={now.getTime()} {...clock} />. Times in {data.timeZone}.
        </p>
        <p className="mt-1">
          Studio shows names, lease holders and recorded results only. Passwords, tokens and
          one-time codes stay in your local configuration and are never shown.
        </p>
        {partial && (
          <p className="text-fg mt-2" role="status">
            Some sources couldn&apos;t be read. Showing what is available.
          </p>
        )}
      </div>
      {data.inventories.map((inventory) => (
        <InventorySection
          key={inventory.source}
          projectId={projectId}
          inventory={inventory}
          clock={clock}
        />
      ))}
      {(data.waiting.runs.length > 0 ||
        data.waiting.unread > 0 ||
        data.waiting.database.state === "unavailable") && (
        <WaitingSection projectId={projectId} waiting={data.waiting} clock={clock} />
      )}
      <BudgetSection budget={data.budget} clock={clock} />
      <p className="text-caption text-fg-2 border-hairline mt-8 border-t pt-4">
        Recent results come from the latest {plural(data.history.scanned, "recorded run")}
        {data.history.scanned >= data.history.limit ? ` (limit ${data.history.limit})` : ""}
        {data.history.skipped
          ? `; ${plural(data.history.skipped, "run")} couldn't be read and ${data.history.skipped === 1 ? "was" : "were"} skipped`
          : ""}
        . A failed run is evidence about a flow, not proof that an account is broken. This page is
        read only: it doesn&apos;t release, revoke or recover leases.
      </p>
    </>
  );
}

function WaitingSection({
  projectId,
  waiting,
  clock,
}: {
  projectId: string;
  waiting: Resources["waiting"];
  clock: Clock;
}) {
  return (
    <section className="border-hairline mt-8 border-t pt-6" aria-labelledby="waiting-heading">
      <h2 id="waiting-heading" className="text-title-s mb-2 font-semibold">
        Waiting for resources
      </h2>
      {waiting.runs.length > 0 && (
        <p className="text-small text-fg-2 mb-3">
          These runs asked for resources and have not recorded an answer. Studio can&apos;t tell
          whether their process is still running, or which holder a run is really waiting for.
        </p>
      )}
      {waiting.database.state === "unavailable" && (
        <p className="text-small text-fg mb-3" role="status">
          Couldn&apos;t read which runs wait for the shared pools. The shared database may be
          unavailable or need its latest migration.
        </p>
      )}
      {waiting.unread > 0 && (
        <p className="text-small text-fg mb-3" role="status">
          {plural(waiting.unread, "waiting run")} in the shared database couldn&apos;t be read and{" "}
          {waiting.unread === 1 ? "is" : "are"} not listed.
        </p>
      )}
      <ul className="divide-hairline divide-y">
        {waiting.runs.map((run, index) => (
          <li key={`${run.run.runId}-${index}`} className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <RunLink projectId={projectId} run={run.run} label={run.flow} />
              <span className="text-small text-fg-2">
                Waiting {duration(clock.now.getTime() - run.since)} for{" "}
                {run.source === "local" ? "local" : "shared"} pools, since{" "}
                <When value={run.since} {...clock} />
              </span>
            </div>
            {run.needs ? (
              <ul className="mt-2 space-y-1">
                {run.needs.map((need, position) => (
                  <Need key={position} need={need} />
                ))}
              </ul>
            ) : (
              <p className="text-small text-fg-2 mt-1">
                What it needs was not recorded. Runs from older CLI versions don&apos;t record it.
              </p>
            )}
            <WaitHolders projectId={projectId} run={run} clock={clock} />
          </li>
        ))}
      </ul>
      {waiting.more > 0 && (
        <p className="text-small text-fg-2 mt-2">
          {plural(waiting.more, "older waiting run")} not shown.
        </p>
      )}
    </section>
  );
}

function Need({ need }: { need: WaitNeed }) {
  const requested = need.requests.map(({ actor, step, count }) =>
    [
      actor === "$flow" ? "the whole flow" : `actor ${actor}`,
      need.requests.length > 1 && need.resource === null && ` (${count})`,
      step && `, first step ${step}`,
    ]
      .filter(Boolean)
      .join("")
  );
  return (
    <li className="text-small min-w-0 wrap-anywhere">
      <p>
        Needs{" "}
        {need.resource === null ? (
          <>
            {need.count} <span className="font-mono">{need.kind}</span>
          </>
        ) : (
          <span className="font-mono">{need.resource}</span>
        )}{" "}
        for {requested.join("; ")}.{" "}
        <span className="text-fg-2">
          {need.pool === null
            ? "These pools couldn't be read."
            : need.pool.total === 0
              ? "It is not in these pools."
              : `${need.pool.free} of ${need.pool.total} free now.`}
        </span>
      </p>
    </li>
  );
}

const HOLDERS_SHOWN = 5;
function WaitHolders({
  projectId,
  run: { holders, moreHolders },
  clock,
}: {
  projectId: string;
  run: WaitingRun;
  clock: Clock;
}) {
  if (!holders.length) return null;
  const list = (items: WaitHolder[], label: string) => (
    <ul className="border-hairline mt-1 space-y-1 border-l pl-3" aria-label={label}>
      {items.map((holder, index) => (
        <HolderItem key={index} projectId={projectId} holder={holder} clock={clock} />
      ))}
    </ul>
  );
  const rest = holders.slice(HOLDERS_SHOWN);
  return (
    <div className="text-small mt-2 min-w-0 wrap-anywhere">
      <p className="text-fg-2">Runs that may be in the way, by what they hold now:</p>
      {list(holders.slice(0, HOLDERS_SHOWN), "Runs that may be in the way")}
      {rest.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer">Show {plural(rest.length, "more run")}</summary>
          {list(rest, "More runs that may be in the way")}
        </details>
      )}
      {moreHolders > 0 && (
        <p className="text-fg-2 mt-1">
          {plural(moreHolders, "run")} not listed here; the pool tables show every holder.
        </p>
      )}
    </div>
  );
}

function HolderItem({
  projectId,
  holder,
  clock,
}: {
  projectId: string;
  holder: WaitHolder;
  clock: Clock;
}) {
  const shown = holder.resources.slice(0, 3).join(", ");
  const more = holder.resources.length - 3;
  return (
    <li>
      {holder.run ? (
        <RunLink projectId={projectId} run={holder.run} />
      ) : (
        <span className="font-medium">A lock without a readable owner</span>
      )}{" "}
      <span className="text-fg-2">
        holds <span className="font-mono">{shown}</span>
        {more > 0 && ` and ${more} more`}
        {holder.expiresAt !== null && (
          <>
            , {holder.state === "expired" || holder.state === "quarantined" ? "expired" : "expires"}{" "}
            <When value={holder.expiresAt} {...clock} />
          </>
        )}
        {holder.state === "orphaned" && ", process exited"}
        {holder.state === "quarantined" && ", needs recovery"}
        {holder.run && !holder.recorded && ", no local record of this run"}
      </span>
    </li>
  );
}

const SOURCES = {
  local: {
    title: "Local pools",
    detail:
      "From QA_RESOURCES and QA_RESOURCE_POOLS in .qa/.env.local, with lease locks on this machine.",
  },
  database: {
    title: "Shared pools",
    detail: "From the QA database. Expiry is decided by the database clock.",
  },
} as const;
const INVENTORY_STATES: Partial<
  Record<Inventory["state"], { title: string; hint: string; problem: boolean }>
> = {
  "not-configured": {
    title: "No local resources configured.",
    hint: "Add QA_RESOURCE_POOLS to .qa/.env.local to lease test accounts to runs.",
    problem: false,
  },
  "not-private": {
    title: "Local resources are hidden.",
    hint: ".qa/.env.local can be read by other users, and the CLI refuses it too. Run chmod 600 .qa/.env.local.",
    problem: true,
  },
  invalid: {
    title: "Couldn't read local resources.",
    hint: "Check QA_RESOURCES and QA_RESOURCE_POOLS in .qa/.env.local. Values are not shown here.",
    problem: true,
  },
  unavailable: {
    title: "Couldn't read the QA database.",
    hint: "Check QA_DATABASE_URL and applied migrations. Local resources are still shown.",
    problem: true,
  },
};

function InventorySection({
  projectId,
  inventory,
  clock,
}: {
  projectId: string;
  inventory: Inventory;
  clock: Clock;
}) {
  const source = SOURCES[inventory.source];
  const state = INVENTORY_STATES[inventory.state];
  const id = `${inventory.source}-pools-heading`;
  return (
    <section className="mb-8" aria-labelledby={id}>
      <h2 id={id} className="text-title-s mb-1 font-semibold">
        {source.title}
      </h2>
      <p className="text-small text-fg-2">{source.detail}</p>
      <PoolCheckNote check={inventory.check} clock={clock} />
      {state ? (
        <div
          className={
            state.problem
              ? "border-hairline bg-surface-1 rounded-md border px-4 py-3"
              : "border-hairline border-y py-4"
          }
          role={state.problem ? "status" : undefined}
        >
          <p className="text-body font-medium">{state.title}</p>
          <p className="text-small text-fg-2 mt-1">{state.hint}</p>
        </div>
      ) : (
        <>
          {inventory.state === "locks-unreadable" && (
            <p
              className="border-hairline bg-surface-1 text-small mb-4 rounded-md border px-4 py-3"
              role="status"
            >
              Some lease locks under ~/.open-qa/locks couldn&apos;t be read. Their resources show as
              owner unknown.
            </p>
          )}
          {inventory.truncated && (
            <p
              className="border-hairline bg-surface-1 text-small mb-4 rounded-md border px-4 py-3"
              role="status"
            >
              This source has more resources than Studio reads at once. The counts below are not
              complete.
            </p>
          )}
          {inventory.pools.length === 0 ? (
            <p className="text-body border-hairline border-y py-4">No resources in this source.</p>
          ) : (
            inventory.pools.map((pool, index) => (
              <PoolSection
                key={`${pool.kind}-${index}`}
                id={`${inventory.source}-pool-${index}`}
                projectId={projectId}
                pool={pool}
                clock={clock}
              />
            ))
          )}
        </>
      )}
    </section>
  );
}

function PoolCheckNote({ check, clock }: { check: PoolCheck | null; clock: Clock }) {
  const words = {
    passed: "passed",
    failed: "failed",
    "not-checked": "not recorded. Run open-qa doctor --save to record it",
    unreadable: "unreadable. Run open-qa doctor --save to replace it",
  } as const;
  return (
    <p className="text-small text-fg-2 mt-1 mb-4">
      {check ? (
        <>
          Account pool check:{" "}
          <span className={check.status === "failed" ? "text-danger font-medium" : "text-fg"}>
            {words[check.status]}
          </span>
          {check.checkedAt && (
            <>
              , <When value={check.checkedAt} {...clock} />
            </>
          )}
          . It checks the pool configuration; sign-in checks for each account are not recorded.
        </>
      ) : (
        "Checks for these accounts are not recorded."
      )}
    </p>
  );
}

// One table serves both widths: below 768 its rows stack, and each cell shows its own label.
// The explicit roles keep the table's semantics when CSS changes the display.
const CELL = "py-1 md:table-cell md:py-3 md:pr-3 max-md:grid max-md:grid-cols-[88px_minmax(0,1fr)]";
function Cell({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <td role="cell" className={cn(CELL, "max-md:gap-x-3", className)}>
      <span className="text-small text-fg-2 md:hidden" aria-hidden="true">
        {label}
      </span>
      <div className="min-w-0">{children}</div>
    </td>
  );
}
function PoolSection({
  id,
  projectId,
  pool,
  clock,
}: {
  id: string;
  projectId: string;
  pool: ResourcePool;
  clock: Clock;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(pool.resources.length / PAGE_SIZE));
  // A refresh can shrink the pool under the page being shown.
  const current = Math.min(page, pages - 1);
  const first = current * PAGE_SIZE;
  const rows = pool.resources.slice(first, first + PAGE_SIZE);
  return (
    <section className="mt-6 first:mt-0" aria-labelledby={id}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={id} className="text-body font-semibold wrap-anywhere">
          {kindLabel(pool.kind)}
        </h3>
        <p className="text-small text-fg-2 flex flex-wrap gap-x-3 tabular-nums">
          <span>{plural(pool.total, "resource")}</span>
          <span>{pool.inUse} in use</span>
          {pool.attention > 0 && (
            <span className="text-fg font-medium">
              {pool.attention} need{pool.attention === 1 ? "s" : ""} a look
            </span>
          )}
        </p>
      </div>
      <table
        role="table"
        className="text-body w-full text-left max-md:block md:table-fixed"
        aria-labelledby={id}
      >
        <thead
          role="rowgroup"
          className="text-small text-fg-3 border-hairline border-b max-md:sr-only"
        >
          <tr role="row">
            <th role="columnheader" scope="col" className="w-[20%] py-2 pr-3 font-medium">
              Resource
            </th>
            <th role="columnheader" scope="col" className="w-[17%] pr-3 font-medium">
              State
            </th>
            <th role="columnheader" scope="col" className="w-[26%] pr-3 font-medium">
              Held by
            </th>
            <th role="columnheader" scope="col" className="w-[13%] pr-3 font-medium">
              Expires
            </th>
            <th role="columnheader" scope="col" className="font-medium">
              Recent results
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup" className="max-md:border-hairline max-md:block max-md:border-t">
          {rows.map((row, index) => (
            <tr
              key={`${row.id}-${first + index}`}
              role="row"
              className="border-hairline border-b align-top max-md:block max-md:py-3"
            >
              <th
                role="rowheader"
                scope="row"
                className="font-mono font-normal wrap-anywhere max-md:block max-md:pb-1 md:py-3 md:pr-3"
              >
                {row.id}
              </th>
              <Cell label="State">
                <State state={row.state} />
              </Cell>
              <Cell label="Held by">
                <Holder projectId={projectId} holder={row.holder} />
              </Cell>
              <Cell label="Expires" className="text-small text-fg-2">
                <Expiry row={row} clock={clock} />
              </Cell>
              <Cell label="Recent" className="md:pr-0">
                <Health projectId={projectId} health={row.health} clock={clock} />
              </Cell>
            </tr>
          ))}
        </tbody>
      </table>
      {pages > 1 && (
        <nav
          className="text-small text-fg-2 mt-3 flex flex-wrap items-center gap-3"
          aria-label={`${kindLabel(pool.kind)} pages`}
        >
          <span className="tabular-nums" role="status">
            {first + 1} to {first + rows.length} of {pool.total}
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
          >
            Previous
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={current === pages - 1}
            onClick={() => setPage(current + 1)}
          >
            Next
          </Button>
        </nav>
      )}
    </section>
  );
}

function State({ state }: { state: ResourceState }) {
  const item = STATES[state];
  return <StatusPill tone={item.tone} icon={item.icon} label={item.word} tooltip={item.hint} />;
}

/** Links only when the server says the ID is safe; a masked ID would not be a valid URL. */
function RunLink({ projectId, run, label }: { projectId: string; run: RunRef; label?: string }) {
  return run.linkId === null ? (
    <span className={cn("wrap-anywhere", label === undefined && "font-mono")}>
      {label ?? run.runId}
    </span>
  ) : (
    <Link
      href={studioUrl(projectId, "runs", run.linkId)}
      className="text-fg inline-flex min-h-6 items-center font-medium wrap-anywhere hover:underline"
    >
      {label ?? run.runId}
    </Link>
  );
}

function Holder({ projectId, holder }: { projectId: string; holder: ResourceHolder | null }) {
  if (!holder) return <span className="text-fg-2">Not held</span>;
  if (!holder.run) return <span className="text-fg-2">Owner not recorded</span>;
  const notes = [
    holder.actor && `as ${holder.actor}`,
    !holder.recorded && "no local record of this run",
    holder.heldAs && `held as ${holder.heldAs}`,
    holder.process === "exited" && "process exited",
    holder.process === "other-host" && "on another machine",
  ].filter(Boolean);
  return (
    <div className="min-w-0">
      <RunLink projectId={projectId} run={holder.run} />
      {notes.length > 0 && (
        <p className="text-caption text-fg-2 flex flex-wrap gap-x-3 wrap-anywhere">
          {notes.map((note) => (
            <span key={String(note)}>{note}</span>
          ))}
        </p>
      )}
    </div>
  );
}

function Expiry({ row, clock }: { row: ResourceRow; clock: Clock }) {
  const at = row.holder?.expiresAt;
  if (at === null || at === undefined) return <>{row.holder ? "Not recorded" : "Not held"}</>;
  return (
    <span
      className={row.state === "expired" || row.state === "quarantined" ? "text-fg" : undefined}
    >
      {row.state === "expired" || row.state === "quarantined" ? "Expired " : ""}
      <When value={at} {...clock} />
    </span>
  );
}

function Health({
  projectId,
  health,
  clock,
}: {
  projectId: string;
  health: ResourceHealth;
  clock: Clock;
}) {
  if (!health.last) return <span className="text-small text-fg-2">No recorded runs</span>;
  const { last } = health;
  const status = QA_STATUS[last.status];
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2">
        <StatusPill
          tone={status.tone}
          icon={RUN_ICONS[last.status] ?? CircleHelp}
          label={status.word}
          tooltip={`Latest run with this resource, ${formatZoned(last.startedAt, clock)}`}
          href={
            last.run.linkId === null ? undefined : studioUrl(projectId, "runs", last.run.linkId)
          }
        />
        <span className="text-caption text-fg-2">
          <When value={last.startedAt} {...clock} />
        </span>
      </div>
      <p className="text-caption text-fg-2 mt-1 flex flex-wrap gap-x-3">
        {health.failedInARow >= 2 && (
          <span className="text-fg font-medium">{health.failedInARow} failed in a row</span>
        )}
        <span>
          {health.lastPassedAt !== null ? (
            <>
              Last passed <When value={health.lastPassedAt} {...clock} />
            </>
          ) : (
            "No passed run recorded"
          )}
        </span>
        <span>{plural(health.runs, "run")}</span>
      </p>
    </div>
  );
}

function limitText({ scope }: BudgetLimit): { label: string; source: string } {
  if (scope === "run")
    return {
      label: "Cost limit per run",
      source: "config.yaml at defaults.budget.usd; suites and flows can override it",
    };
  if (scope === "batch")
    return {
      label: "Ask before batches above",
      source:
        "config.yaml at confirmAbove.usd; when unset, the CLI uses its built-in confirmation threshold",
    };
  return {
    label: `Cost limit per ${scope} run`,
    source: `config.yaml at budgets.${scope}.usd`,
  };
}
function SpendSources({ sources }: { sources: Budget["sources"] }) {
  const { database, local } = sources;
  if (database.state === "not-configured") return <>From the run store on this machine.</>;
  if (database.state === "unavailable")
    return (
      <span className="text-fg" role="status">
        Couldn&apos;t read spend from the shared database. These totals only count the run store on
        this machine.
      </span>
    );
  return (
    <>
      {plural(local, "run")} from this machine and {database.runs} only in the shared database. A
      run in both counts once, with what either one recorded.
    </>
  );
}

function BudgetSection({ budget, clock }: { budget: Budget; clock: Clock }) {
  const rows: { label: string; value: ReactNode; source: string }[] = [
    {
      label: budget.costUnknownRuns > 0 ? "Metered cost, priced part" : "Metered cost",
      value: (
        <>
          {usd(budget.meteredUsd)} across {plural(budget.meteredRuns, "run")}
          {budget.costUnknownRuns > 0 && (
            <span className="text-fg-2 block">
              {plural(budget.costUnknownRuns, "run")} had usage without a known price, so the total
              may be higher.
            </span>
          )}
        </>
      ),
      source: "Metered cost recorded in this period, including by unfinished runs",
    },
    {
      label: "Without metered cost",
      value: plural(budget.unmeteredRuns, "run"),
      source: "Runs that recorded usage without a price, such as subscription login",
    },
    {
      label: "Usage not recorded",
      value: plural(budget.noUsageRuns, "run"),
      source: "Unfinished runs, or runs from CLIs that did not record usage",
    },
    {
      label: "Stopped at a limit",
      value: plural(budget.stoppedAtBudget, "run"),
      source: "Runs the conductor stopped at their budget",
    },
    {
      label: "Work",
      value: `${plural(budget.actions, "action")}, ${budget.minutes} minutes`,
      source: "Recorded actions and run minutes",
    },
    ...budget.limits.map((limit) => ({
      ...limitText(limit),
      value: limit.usd === null ? "Not set" : usd(limit.usd),
    })),
  ];
  return (
    <section className="border-hairline mt-8 border-t pt-6" aria-labelledby="budget-heading">
      <h2 id="budget-heading" className="text-title-s mb-1 font-semibold">
        Spend
      </h2>
      <p className="text-small text-fg-2 mb-2">
        {plural(budget.runs, "run")} started since <When value={budget.since} {...clock} /> (
        {budget.days} days). open-qa records cost per run; provider balances and team budgets
        aren&apos;t available here. A limit that is not set is not treated as unlimited.
      </p>
      <p className="text-small text-fg-2 mb-2">
        <SpendSources sources={budget.sources} />
      </p>
      <dl className="divide-hairline divide-y">
        {rows.map((row) => (
          <div
            key={row.label}
            className="grid gap-1 py-3 md:grid-cols-[200px_minmax(0,1fr)] md:gap-x-4"
          >
            <dt className="text-small text-fg-2">{row.label}</dt>
            <dd className="text-body min-w-0 wrap-anywhere">
              <div>{row.value}</div>
              <p className="text-caption text-fg-2 mt-1">{row.source}</p>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
