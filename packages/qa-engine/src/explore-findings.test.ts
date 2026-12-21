import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type { RunEvent } from "./protocol/events";
import { exploreFindings } from "./explore-findings";
import { findingSchema } from "./protocol/reviewer";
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

it("stores a fixed-size digest even for long paths and titles", () => {
  const path = "/settings".repeat(120),
    title = "Broken ".repeat(55).trim();
  const [finding] = exploreFindings([
    { ...click, data: { pagePath: path } },
    { ...report, args: { ...report.args, title } },
  ]);
  const expected = createHash("sha256")
    .update(JSON.stringify([path, "button save", title.toLowerCase()]))
    .digest("hex");
  expect(finding?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(finding?.fingerprint).toBe(expected);
});

it("distinguishes pages that have the same redacted diagnostic path", () => {
  const event = (path: string) => ({
    ...click,
    data: {
      pagePath: "/settings/[omitted]",
      pagePathHash: createHash("sha256").update(path).digest("hex"),
    },
  });
  expect(
    exploreFindings([
      event("/settings/notification-preferences"),
      report,
      event("/settings/connected-applications"),
      report,
    ])
  ).toHaveLength(2);
});

it("deduplicates a report before and after an untargeted action on the opened page", () => {
  const hash = "a".repeat(64);
  const result = exploreFindings([
    {
      by: "conductor",
      actor: "explorer",
      view: "page",
      kind: "view_opened",
      type: "page",
      seq: 1,
      t: 0,
      url: "https://example.test/private",
      pagePathHash: hash,
    },
    { ...report, step: "explore", seq: 2, t: 1 },
    { ...click, seq: 3, t: 2, target: undefined, data: { pagePathHash: hash } },
    { ...report, step: "explore", seq: 4, t: 3 },
  ]);
  expect(result).toHaveLength(1);
  expect(result[0]).not.toHaveProperty("step");
  expect(result[0]!.eventSeqs).toEqual([2]);
});

it("retains the button that caused each crash after reopening the view", () => {
  const hash = "a".repeat(64);
  const events = ["Save", "Send"].flatMap((name, i): RunEvent[] => {
    const seq = 4 * i + 1;
    return [
      { ...click, seq, t: seq, ok: false, target: { layer: "semantic", role: "button", name } },
      { kind: "page_crash", seq: seq + 1, t: seq + 1, view: "page", by: "system" },
      {
        kind: "view_opened",
        actor: "explorer",
        view: "page",
        type: "page",
        url: "https://example.test/",
        pagePathHash: hash,
        seq: seq + 2,
        t: seq + 2,
        by: "conductor",
      },
      { ...report, seq: seq + 3, t: seq + 3, data: { pagePathHash: hash } },
    ];
  });
  const findings = exploreFindings(events);
  expect(findings).toHaveLength(2);
  expect(findings[0]?.eventSeqs).toContain(1);
  expect(findings[1]?.eventSeqs).toContain(5);
});
