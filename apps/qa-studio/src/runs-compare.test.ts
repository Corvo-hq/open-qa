import { expect, it } from "vitest";
import { projectStatus } from "@corvo/qa-inspect";
import { changedRuns, sameRuns } from "./runs-compare";
import type { RunsData } from "./runs-types";

const data: RunsData = {
  since: null,
  rows: [
    {
      id: "one",
      flow: "Sign in",
      startedAt: 1,
      timeZone: "UTC",
      status: projectStatus({ verdict: "passed" }),
      target: null,
      duration: null,
      usage: null,
    },
  ],
  nextCursor: null,
  skipped: 0,
  flows: ["Sign in"],
  targets: [],
  timeZone: "UTC",
  timeZoneFallback: false,
};
it("ignores object property order after restoring validated browser storage", () => {
  const reordered = {
    ...data,
    rows: data.rows.map((row) => Object.fromEntries(Object.entries(row).reverse()) as typeof row),
  };
  expect(sameRuns(data, reordered)).toBe(true);
  expect(changedRuns(data, reordered)).toBe(0);
  expect(sameRuns({ ...data, since: 100 }, { ...data, since: 200 })).toBe(true);
});
it("counts arriving/changed records once and detects removed or reordered rows", () => {
  const added = { ...data, rows: [{ ...data.rows[0]!, id: "two" }, ...data.rows] };
  expect(changedRuns(data, added)).toBe(1);
  expect(changedRuns(added, data)).toBe(0);
  expect(sameRuns(added, data)).toBe(false);
  const shifted = { ...added, rows: [added.rows[0]!] };
  expect(changedRuns(data, shifted)).toBe(1);
  expect(
    changedRuns(data, {
      ...data,
      rows: [{ ...data.rows[0]!, status: projectStatus({ verdict: "failed" }) }],
    })
  ).toBe(1);
  expect(sameRuns(added, { ...added, rows: [...added.rows].reverse() })).toBe(false);
});
