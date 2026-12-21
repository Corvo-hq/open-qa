import { expect, it } from "vitest";
import type { RunEvent } from "./events";
import { exploreFindings } from "./explore";
import { findingSchema } from "./reviewer";
const click: RunEvent = {
  kind: "action",
  seq: 1,
  t: 50,
  ms: 10,
  by: "agent",
  view: "page",
  ok: true,
  tool: "web_click",
  args: {},
  data: { pagePath: "/settings" },
  target: { layer: "semantic", role: "button", name: "Save" },
};
const report: RunEvent = {
  kind: "action",
  seq: 42,
  t: 40000,
  ms: 10,
  by: "agent",
  view: "page",
  ok: true,
  tool: "report_finding",
  args: {
    view: "page",
    title: "Broken",
    description: "Nothing changed",
    reproductionSteps: ["Save settings"],
    expected: "Confirmation",
    category: "functional",
    severity: "low",
  },
};
it("retains the triggering action under network noise and delayed or repeated reports", () => {
  const noise: RunEvent[] = Array.from({ length: 40 }, (_, i) => ({
    kind: "network",
    by: "system",
    seq: i + 2,
    t: 39900 + i,
    view: "page",
    url: "https://test.invalid/asset",
    method: "GET",
    ms: 1,
  }));
  const findings = exploreFindings([
    click,
    ...noise,
    report,
    {
      ...report,
      seq: 43,
      args: { ...report.args, title: "Broken.", category: "other", severity: "high" },
    },
  ]);
  expect(findings).toHaveLength(1);
  const [f] = findings;
  expect(f).toMatchObject({
    severity: "high",
    title: "Broken",
    replay: { from: 10000, to: 40000, view: "page" },
  });
  expect(f!.eventSeqs).toContain(1);
  expect(f!.eventSeqs).toHaveLength(32);
  expect(
    exploreFindings([{ ...click, data: { pagePath: "/profile" } }, report])[0]?.fingerprint
  ).not.toEqual(f!.fingerprint);
  expect(
    findingSchema.parse({
      actor: "alice",
      step: "check",
      category: "scope",
      description: "Legacy observation",
      severity: "low",
      shots: [],
      eventSeqs: [],
    })
  ).toMatchObject({ step: "check" });
});

it("keeps different observations about the same control", () => {
  const titles = ["Wrong total", "Missing label", "Spelling error"];
  expect(
    exploreFindings([
      click,
      ...titles.map((title, i) => ({
        ...report,
        seq: report.seq + i,
        args: { ...report.args, title },
      })),
    ]).map((f) => f.title)
  ).toEqual(titles);
});
