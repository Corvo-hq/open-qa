import { expect, it } from "vitest";
import { parseRunsQuery, runsSearch } from "./runs-query";
import { safeNext } from "./urls";

it("round trips URL filters and preserves scoped recovery links", () => {
  const query = parseRunsQuery(
    new URLSearchParams("q=sign+in&flow=login&target=local&result=failed&date=7d")
  );
  expect(parseRunsQuery(new URLSearchParams(runsSearch(query)))).toEqual(query);
  const pinned = parseRunsQuery(new URLSearchParams("date=7d&since=123456"));
  expect(parseRunsQuery(new URLSearchParams(runsSearch(pinned)))).toEqual(pinned);
  expect(safeNext(`/projects/demo/runs?${runsSearch(query)}`, "demo")).toBe(
    `/projects/demo/runs?${runsSearch(query)}`
  );
});
it("rejects invalid filters and cursors without accepting arbitrary paths", () => {
  for (const value of [
    "result=green",
    "date=yesterday",
    "q=" + "a".repeat(257),
    "cursor=../secret",
    "result=passed&result=failed",
    "date=1d&since=-1",
    "date=1d&since=NaN",
    "date=1d&since=9007199254740992",
    "date=1d&since=1&since=2",
    "date=1d&cursor=" + encodeURIComponent(JSON.stringify({ startedAt: 100, id: "run" })),
  ])
    expect(() => parseRunsQuery(new URLSearchParams(value))).toThrow("Invalid runs query");
});
