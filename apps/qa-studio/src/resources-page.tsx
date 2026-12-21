"use client";
import type { ReactNode } from "react";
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
import Link from "@/ui/link";
import { PageHeader } from "@/ui/kit/page-header";
import { StatusPill, type PillTone } from "@/ui/kit/status-pill";
import { SectionLayout } from "@/ui/shell/section-layout";
import { formatTimeOrDateTime, formatZoned } from "@/ui/lib/format-time";
import { ReadBoundary } from "./read-boundary";
import { settingsItems } from "./settings-nav";
import { studioUrl } from "./urls";
import type { ReadResult } from "./port";
import type {
  Budget,
  Inventory,
  ResourceHealth,
  ResourceHolder,
  ResourcePool,
  ResourceRow,
  ResourceState,
  Resources,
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
const TONES = new Set<PillTone>(["info", "success", "warning", "danger", "neutral"]);

function When({ value, timeZone, now }: { value: number; timeZone: string; now: Date }) {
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
      {data.waiting.length > 0 && (
        <section className="border-hairline mt-8 border-t pt-6" aria-labelledby="waiting-heading">
          <h2 id="waiting-heading" className="text-title-s mb-2 font-semibold">
            Waiting for resources
          </h2>
          <p className="text-small text-fg-2 mb-3">
            The last recorded phase of these runs is leasing. Studio can&apos;t tell whether their
            process is still running.
          </p>
          <ul className="divide-hairline divide-y">
            {data.waiting.map((run) => (
              <li
                key={run.runId}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3"
              >
                <RunLink projectId={projectId} runId={run.runId} inProject label={run.flow} />
                <span className="text-small text-fg-2">
                  Started <When value={run.startedAt} {...clock} />
                </span>
              </li>
            ))}
          </ul>
        </section>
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
  clock: { timeZone: string; now: Date };
}) {
  const source = SOURCES[inventory.source];
  const state = INVENTORY_STATES[inventory.state];
  const id = `${inventory.source}-pools-heading`;
  return (
    <section className="mb-8" aria-labelledby={id}>
      <h2 id={id} className="text-title-s mb-1 font-semibold">
        {source.title}
      </h2>
      <p className="text-small text-fg-2 mb-4">{source.detail}</p>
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
          {inventory.pools.length === 0 ? (
            <p className="text-body border-hairline border-y py-4">No resources in this source.</p>
          ) : (
            inventory.pools.map((pool) => (
              <PoolSection
                key={pool.kind}
                projectId={projectId}
                source={inventory.source}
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

function PoolSection({
  projectId,
  source,
  pool,
  clock,
}: {
  projectId: string;
  source: Inventory["source"];
  pool: ResourcePool;
  clock: { timeZone: string; now: Date };
}) {
  const id = `${source}-pool-${pool.kind}`;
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
      <div className="hidden md:block">
        <table className="text-body w-full table-fixed text-left">
          <caption className="sr-only">
            {kindLabel(pool.kind)}: lease state, holder, expiry and recent results
          </caption>
          <thead className="text-small text-fg-3 border-hairline border-b">
            <tr>
              <th scope="col" className="w-[20%] py-2 pr-3 font-medium">
                Resource
              </th>
              <th scope="col" className="w-[17%] pr-3 font-medium">
                State
              </th>
              <th scope="col" className="w-[26%] pr-3 font-medium">
                Held by
              </th>
              <th scope="col" className="w-[13%] pr-3 font-medium">
                Expires
              </th>
              <th scope="col" className="font-medium">
                Recent results
              </th>
            </tr>
          </thead>
          <tbody>
            {pool.resources.map((row, index) => (
              <tr key={`${row.id}-${index}`} className="border-hairline border-b align-top">
                <th scope="row" className="py-3 pr-3 font-mono font-normal wrap-anywhere">
                  {row.id}
                </th>
                <td className="py-3 pr-3">
                  <State state={row.state} />
                </td>
                <td className="py-3 pr-3">
                  <Holder projectId={projectId} holder={row.holder} />
                </td>
                <td className="text-small text-fg-2 py-3 pr-3">
                  <Expiry row={row} clock={clock} />
                </td>
                <td className="py-3">
                  <Health projectId={projectId} health={row.health} clock={clock} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul
        className="divide-hairline border-hairline divide-y border-y md:hidden"
        aria-label={kindLabel(pool.kind)}
      >
        {pool.resources.map((row, index) => (
          <li key={`${row.id}-${index}`} className="py-3">
            <div className="flex items-start justify-between gap-3">
              <p className="min-w-0 font-mono wrap-anywhere">{row.id}</p>
              <State state={row.state} />
            </div>
            <dl className="text-small mt-2 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-2">
              <dt className="text-fg-2">Held by</dt>
              <dd className="min-w-0">
                <Holder projectId={projectId} holder={row.holder} />
              </dd>
              <dt className="text-fg-2">Expires</dt>
              <dd className="text-fg-2 min-w-0">
                <Expiry row={row} clock={clock} />
              </dd>
              <dt className="text-fg-2">Recent</dt>
              <dd className="min-w-0">
                <Health projectId={projectId} health={row.health} clock={clock} />
              </dd>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}

function State({ state }: { state: ResourceState }) {
  const item = STATES[state];
  return <StatusPill tone={item.tone} icon={item.icon} label={item.word} tooltip={item.hint} />;
}

function RunLink({
  projectId,
  runId,
  inProject,
  label,
}: {
  projectId: string;
  runId: string;
  inProject: boolean;
  label?: string;
}) {
  return inProject ? (
    <Link
      href={studioUrl(projectId, "runs", runId)}
      className="text-fg inline-flex min-h-6 items-center font-medium wrap-anywhere hover:underline"
    >
      {label ?? runId}
    </Link>
  ) : (
    <span className="font-mono wrap-anywhere">{label ?? runId}</span>
  );
}

function Holder({ projectId, holder }: { projectId: string; holder: ResourceHolder | null }) {
  if (!holder) return <span className="text-fg-2">Not held</span>;
  if (!holder.runId) return <span className="text-fg-2">Owner not recorded</span>;
  const notes = [
    holder.actor && `as ${holder.actor}`,
    !holder.inProject && "run not in this project",
    holder.heldAs && `held as ${holder.heldAs}`,
    holder.process === "exited" && "process exited",
    holder.process === "other-host" && "on another machine",
  ].filter(Boolean);
  return (
    <div className="min-w-0">
      <RunLink projectId={projectId} runId={holder.runId} inProject={holder.inProject} />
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

function Expiry({ row, clock }: { row: ResourceRow; clock: { timeZone: string; now: Date } }) {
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
  clock: { timeZone: string; now: Date };
}) {
  if (!health.last) return <span className="text-small text-fg-2">No recorded runs</span>;
  const tone = TONES.has(health.last.tone as PillTone) ? (health.last.tone as PillTone) : "neutral";
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2">
        <StatusPill
          tone={tone}
          icon={RUN_ICONS[health.last.status] ?? CircleHelp}
          label={health.last.word}
          tooltip={`Latest run with this resource, ${formatZoned(health.last.startedAt, clock)}`}
          href={studioUrl(projectId, "runs", health.last.runId)}
        />
        <span className="text-caption text-fg-2">
          <When value={health.last.startedAt} {...clock} />
        </span>
      </div>
      <p className="text-caption text-fg-2 mt-1 flex flex-wrap gap-x-3">
        {health.failedInARow >= 2 && (
          <span className="text-fg font-medium">{health.failedInARow} failed in a row</span>
        )}
        <span>
          {health.lastPassed ? (
            <>
              Last passed <When value={health.lastPassed.startedAt} {...clock} />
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

function BudgetSection({
  budget,
  clock,
}: {
  budget: Budget;
  clock: { timeZone: string; now: Date };
}) {
  const rows: { label: string; value: ReactNode; source: string }[] = [
    {
      label: "Metered cost",
      value: (
        <>
          {usd(budget.meteredUsd)} across {plural(budget.meteredRuns, "run")}
          {budget.costUnknownRuns > 0 && (
            <span className="text-fg-2 block">
              {plural(budget.costUnknownRuns, "run")} could only be partly priced, so the real cost
              is higher.
            </span>
          )}
        </>
      ),
      source: "Sum of costUsd recorded by finished runs",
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
      label: limit.label,
      value: limit.value ?? "Not set",
      source: limit.source,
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
