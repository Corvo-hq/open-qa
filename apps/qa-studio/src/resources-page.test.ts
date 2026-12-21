import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TooltipProvider } from "@/ui/components/tooltip";
import { ResourcesPage } from "./resources-page";
import type { Budget, ResourceRow, Resources, WaitHolder, WaitingRun } from "./resources-types";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const masked = { runId: "run-[redacted]", linkId: null };
const linked = (runId: string) => ({ runId, linkId: runId });
const unused = { runs: 0, last: null, lastPassedAt: null, failedInARow: 0 };
const budget: Budget = {
  days: 30,
  since: NOW - 30 * 86_400_000,
  runs: 2,
  meteredUsd: 0.75,
  meteredRuns: 2,
  costUnknownRuns: 0,
  unmeteredRuns: 0,
  noUsageRuns: 0,
  stoppedAtBudget: 0,
  actions: 0,
  minutes: 0,
  sources: { local: 2, database: { state: "not-configured", runs: 0 } },
  limits: [
    { scope: "run", usd: 2.5 },
    { scope: "T1", usd: 1 },
    { scope: "batch", usd: null },
  ],
};
function data(override: {
  resources?: ResourceRow[];
  waiting?: WaitingRun[];
  waits?: Partial<Resources["waiting"]>;
  budget?: Partial<Budget>;
  check?: Resources["inventories"][number]["check"];
}): Resources {
  const rows = override.resources ?? [];
  return {
    timeZone: "UTC",
    inventories: [
      {
        source: "local",
        state: "available",
        truncated: false,
        check: override.check ?? null,
        pools: rows.length
          ? [{ kind: "app-user", total: rows.length, inUse: 0, attention: 0, resources: rows }]
          : [],
      },
    ],
    history: { scanned: 1, limit: 200, skipped: 0 },
    waiting: {
      runs: override.waiting ?? [],
      more: 0,
      unread: 0,
      database: { state: "not-configured" },
      ...override.waits,
    },
    budget: { ...budget, ...override.budget },
  };
}
function render(override: Parameters<typeof data>[0]) {
  const html = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(ResourcesPage, {
        projectId: "demo",
        pending: false,
        onRetry: () => {},
        result: {
          schemaVersion: 1,
          source: "local",
          capturedAt: new Date(NOW).toISOString(),
          completeness: "complete",
          kind: "success",
          data: data(override),
        },
      })
    )
  );
  return {
    html,
    text: html
      .replace(/<[^>]+>/g, "")
      .replaceAll("&#x27;", "'")
      .replaceAll("&amp;", "&"),
  };
}
const row = (id: string, extra: Partial<ResourceRow> = {}): ResourceRow => ({
  id,
  state: "available",
  holder: null,
  health: unused,
  ...extra,
});

it("renders masked run IDs as text in the holder, health and waiting parts", () => {
  const { html, text } = render({
    resources: [
      row("alice", {
        state: "leased",
        holder: {
          run: masked,
          recorded: true,
          actor: "buyer",
          expiresAt: NOW + 60_000,
          process: "running",
          heldAs: null,
        },
        health: {
          ...unused,
          runs: 1,
          last: { run: masked, startedAt: NOW - 1000, status: "failed" },
        },
      }),
    ],
    waiting: [
      {
        run: masked,
        source: "local",
        flow: "checkout",
        since: NOW - 125 * 60_000,
        needs: [
          {
            kind: "app-user",
            resource: null,
            count: 1,
            requests: [{ actor: "buyer", step: "sign_in", count: 1 }],
            pool: { free: 0, total: 1 },
          },
        ],
        holders: [
          { run: masked, recorded: true, state: "leased", resources: ["alice"], expiresAt: null },
        ],
        moreHolders: 0,
      },
    ],
  });
  expect(html).not.toMatch(/href="[^"]*\/runs/);
  expect(text).toContain("run-[redacted]");
  expect(text).toContain("Failed");
  expect(text).toContain("Waiting 2 h 5 min for local pools");
});

const holder = (id: string, extra: Partial<WaitHolder> = {}): WaitHolder => ({
  run: linked(id),
  recorded: true,
  state: "leased",
  resources: ["a"],
  expiresAt: null,
  ...extra,
});
const waits: WaitingRun = {
  run: linked("waiting"),
  source: "local",
  flow: "checkout",
  since: NOW - 3 * 60_000,
  needs: [
    {
      kind: "app-user",
      resource: null,
      count: 3,
      requests: [
        { actor: "buyer", step: "sign_in", count: 2 },
        { actor: "$flow", step: null, count: 1 },
      ],
      pool: { free: 1, total: 6 },
    },
  ],
  holders: [],
  moreHolders: 0,
};
it("names what a waiting run needs and links the runs that may be in its way", () => {
  const { html, text } = render({
    waiting: [
      {
        ...waits,
        holders: [
          holder("holder", {
            state: "orphaned",
            resources: ["a", "b", "c", "d"],
            expiresAt: NOW + 60_000,
          }),
          holder("", {
            run: { runId: "elsewhere", linkId: null },
            recorded: false,
            resources: ["e"],
          }),
          holder("", { run: null, recorded: false, state: "unknown", resources: ["f"] }),
          holder("stuck", { state: "quarantined", expiresAt: NOW - 60_000 }),
        ],
      },
      { ...waits, run: linked("old"), flow: "older", source: "database", needs: null },
    ],
  });
  expect(text).toContain("Waiting 3 min for local pools");
  expect(text).toContain("Waiting 3 min for shared pools");
  expect(text).toContain(
    "Needs 3 app-user for actor buyer (2), first step sign_in; the whole flow (1). 1 of 6 free now."
  );
  expect(text).toContain("holder holds a, b, c and 1 more, expires 12:01, process exited");
  expect(html).toContain('href="/projects/demo/runs/holder"');
  expect(text).toContain("elsewhere holds e, no local record of this run");
  expect(text).toContain("A lock without a readable owner holds f");
  expect(text).toContain("stuck holds a, expired 11:59, needs recovery");
  expect(text).toContain("What it needs was not recorded");
  // The page lists candidates; it does not say which one is the cause.
  expect(text).toContain("Runs that may be in the way");
  expect(text).not.toMatch(/blocked by/i);
  expect(html.match(/<details/g)).toBeNull();
});

it("keeps every holder of a long list on the page and says what is left out", () => {
  const holders = Array.from({ length: 7 }, (_, index) => holder(`h-${index}`));
  const { html, text } = render({
    waiting: [{ ...waits, holders, moreHolders: 3 }],
    waits: { more: 4 },
  });
  for (const { run } of holders) expect(html).toContain(`href="/projects/demo/runs/${run!.runId}"`);
  expect(html.indexOf("runs/h-4")).toBeLessThan(html.indexOf("<details"));
  expect(html.indexOf("runs/h-5")).toBeGreaterThan(html.indexOf("<details"));
  // The button promises what it opens. What the page does not have is said outside it.
  expect(text).toContain("Show 2 more runs");
  expect(html.indexOf("3 runs not listed here")).toBeGreaterThan(html.indexOf("</details>"));
  expect(text).toContain("4 older waiting runs not shown");
});

it("says when the waits for the shared pools could not be read", () => {
  const unread = "Couldn't read which runs wait for the shared pools";
  const { text } = render({ waits: { database: { state: "unavailable" } } });
  expect(text).toContain("Waiting for resources");
  expect(text).toContain(unread);
  expect(render({}).text).not.toContain("Waiting for resources");
  expect(render({ waits: { unread: 1 } }).text).toContain(
    "1 waiting run in the shared database couldn't be read and is not listed."
  );
  expect(render({ waiting: [waits] }).text).not.toContain(unread);
});

it("renders one page of a large pool, once", () => {
  const rows = Array.from({ length: 1000 }, (_, index) => row(`user-${index}-end`));
  const { html, text } = render({ resources: rows });
  expect(html.match(/user-0-end/g)).toHaveLength(1);
  expect(html.match(/role="rowheader"/g)).toHaveLength(25);
  expect(text).toContain("1 to 25 of 1000");
  expect(render({ resources: rows.slice(0, 25) }).html).not.toContain("Next");
});

it("shows the pool check with its time and says single accounts are not checked", () => {
  const check = render({ check: { status: "failed", checkedAt: "2026-12-20T10:30:00.000Z" } });
  expect(check.text).toContain("Account pool check: failed, 10:30");
  expect(check.text).toContain("sign-in checks for each account are not recorded");
  expect(render({ check: { status: "not-checked", checkedAt: null } }).text).toContain(
    "Account pool check: not recorded"
  );
});

it("claims no more about cost than the records do", () => {
  const priced = render({}).text;
  expect(priced).toContain("$0.75 across 2 runs");
  expect(priced).not.toContain("priced part");
  // Cost adds up while a run goes on, so it is not only that of finished runs.
  expect(priced).toContain("Metered cost recorded in this period, including by unfinished runs");
  expect(priced).toContain("Cost limit per T1 run$1.00");
  expect(priced).toContain("Ask before batches aboveNot set");
  const partly = render({ budget: { costUnknownRuns: 1 } }).text;
  expect(partly).toContain("Metered cost, priced part");
  expect(partly).toContain("the total may be higher");
  const both = { local: 1, database: { state: "available", runs: 1 } } as const;
  expect(render({ budget: { sources: both } }).text).toContain(
    "1 run from this machine and 1 only in the shared database"
  );
  const down = { local: 2, database: { state: "unavailable", runs: 0 } } as const;
  expect(render({ budget: { sources: down } }).text).toContain(
    "Couldn't read spend from the shared database"
  );
});
