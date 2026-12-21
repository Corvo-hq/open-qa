import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TooltipProvider } from "@/ui/components/tooltip";
import { ResourcesPage } from "./resources-page";
import type { Budget, ResourceRow, Resources, WaitingRun } from "./resources-types";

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
    waiting: override.waiting ?? [],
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
        flow: "checkout",
        since: NOW - 125 * 60_000,
        needs: [
          {
            kind: "app-user",
            resource: null,
            count: 1,
            requests: [{ actor: "buyer", step: "sign_in", count: 1 }],
            pool: { free: 0, total: 1 },
            blockers: [
              {
                run: masked,
                recorded: true,
                state: "leased",
                resources: ["alice"],
                expiresAt: null,
              },
            ],
            moreBlockers: 0,
          },
        ],
      },
    ],
  });
  expect(html).not.toMatch(/href="[^"]*\/runs/);
  expect(text).toContain("run-[redacted]");
  expect(text).toContain("Failed");
  expect(text).toContain("Waiting 2 h 5 min");
});

it("names what a waiting run needs and links the runs in its way", () => {
  const { html, text } = render({
    waiting: [
      {
        run: linked("waiting"),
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
            blockers: [
              {
                run: linked("holder"),
                recorded: true,
                state: "orphaned",
                resources: ["a", "b", "c", "d"],
                expiresAt: NOW + 60_000,
              },
              {
                run: { runId: "elsewhere", linkId: null },
                recorded: false,
                state: "leased",
                resources: ["e"],
                expiresAt: null,
              },
            ],
            moreBlockers: 1,
          },
        ],
      },
      { run: linked("old"), flow: "older", since: NOW - 1000, needs: null },
    ],
  });
  expect(text).toContain("Waiting 3 min");
  expect(text).toContain(
    "Needs 3 app-user for actor buyer (2), first step sign_in; the whole flow (1). 1 of 6 free now."
  );
  expect(text).toContain(
    "Blocked by holder holding a, b, c and 1 more, expires 12:01, process exited"
  );
  expect(html).toContain('href="/projects/demo/runs/holder"');
  expect(text).toContain("Blocked by elsewhere holding e, no local record of this run");
  expect(text).toContain("and 1 more run");
  expect(text).toContain("What it needs was not recorded");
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
  expect(priced).toContain("Cost limit per T1 run$1.00");
  expect(priced).toContain("Ask before batches aboveNot set");
  const partly = render({ budget: { costUnknownRuns: 1 } }).text;
  expect(partly).toContain("Metered cost, priced part");
  expect(partly).toContain("the total may be higher");
  const both = { local: 1, database: { state: "available", runs: 1 } } as const;
  expect(render({ budget: { sources: both } }).text).toContain(
    "1 run from this machine and 1 from the shared database"
  );
  const down = { local: 2, database: { state: "unavailable", runs: 0 } } as const;
  expect(render({ budget: { sources: down } }).text).toContain(
    "Couldn't read spend from the shared database"
  );
});
