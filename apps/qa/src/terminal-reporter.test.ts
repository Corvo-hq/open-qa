import { compile, parseFlow } from "@corvo/qa-engine";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { expect, it } from "vitest";
import { TerminalReporter } from "./terminal-reporter";

const plan = compile(
  parseFlow({
    key: "chat.lanes",
    name: "兩個人",
    story: "alice 和 bob 各自看首頁",
    actors: { alice: { views: ["web"] }, bob: { views: ["web"] } },
    views: { web: { surface: "web", start: "/" } },
    steps: [
      { id: "a", actor: "alice", do: "看首頁" },
      { id: "b", actor: "bob", wait_for: "alice.ready", do: "看首頁" },
    ],
  })
);
const event = (seq: number, t: number, fields: object) =>
  ({ seq, t, by: "conductor", ...fields }) as RunEvent;

it("explains unknown pricing without silently treating it as free", () => {
  const lines: string[] = [];
  const reporter = new TerminalReporter(plan, (line) => lines.push(line));
  reporter.event(
    event(1, 0, { kind: "usage", inputTokens: 10, outputTokens: 2, costUnknown: true })
  );
  expect(lines).toEqual([expect.stringContaining("Cost unknown")]);
});

it("counts agent and program actions per lane and run, excludes hook and conductor actions, and resets", () => {
  const lines: string[] = [];
  const reporter = new TerminalReporter(plan, (line) => lines.push(line));
  reporter.event(event(1, 0, { kind: "step_started", actor: "alice", step: "a" }));
  reporter.event(event(2, 0, { kind: "step_started", actor: "bob", step: "b" }));
  for (const [index, by] of ["agent", "program", "hook", "conductor"].entries())
    reporter.event(
      event(index + 3, 100, {
        kind: "action",
        by,
        actor: by === "agent" ? "bob" : "alice",
        tool: "view_text",
        args: {},
        ok: true,
        ms: 1,
      })
    );
  reporter.event(
    event(7, 1000, { kind: "step_finished", actor: "alice", step: "a", status: "passed" })
  );
  reporter.event(
    event(8, 1000, { kind: "step_finished", actor: "bob", step: "b", status: "passed" })
  );
  reporter.event(event(9, 1000, { kind: "run_finished", verdict: "passed" }));
  reporter.event(event(10, 0, { kind: "run_finished", verdict: "passed" }));
  expect(lines.slice(2)).toEqual([
    "    alice · passed · step a · 1 actions · 1.0s",
    "    bob · passed · step b · 1 actions · 1.0s",
    "    passed · 2 actions · 1.0s",
    "    passed · 0 actions · 0.0s",
  ]);
});

it("keeps each lane's step timing and actions apart and prints the deadlock graph", () => {
  const lines: string[] = [];
  const reporter = new TerminalReporter(plan, (line) => lines.push(line));
  for (const item of [
    event(1, 0, { kind: "step_started", actor: "alice", step: "a" }),
    event(2, 500, { kind: "step_started", actor: "bob", step: "b" }),
    event(3, 600, {
      kind: "action",
      by: "agent",
      actor: "bob",
      tool: "web_click",
      args: {},
      ok: true,
      ms: 1,
    }),
    event(4, 2000, { kind: "step_finished", actor: "alice", step: "a", status: "passed" }),
    event(5, 2500, {
      kind: "deadlock",
      lanes: [
        { actor: "alice", waitsFor: [] },
        { actor: "bob", step: "c", waitsFor: ["signal alice.ready"] },
      ],
    }),
  ])
    reporter.event(item);
  expect(lines).toEqual([
    "    alice · step a started: 看首頁",
    "    bob · step b started: 看首頁",
    "    alice · passed · step a · 0 actions · 2.0s",
    "    deadlock · alice · finished",
    "    deadlock · bob · step c waits for signal alice.ready",
  ]);
});

it.each(["failed", "inconclusive"])(
  "prints judge %s with confidence, source and safe reason",
  (verdict) => {
    const lines: string[] = [];
    const reporter = new TerminalReporter(plan, (line) => lines.push(line));
    reporter.event(
      event(1, 0, {
        kind: "judge_result",
        actor: "alice",
        step: "a",
        condition: "Summary",
        result: {
          verdict,
          confidence: 0.8,
          reason: "Missing service\n\u001b[31m",
          evidence: { source: "local-runtime:codex" },
        },
      })
    );
    expect(lines).toEqual([
      "      alice · judge " +
        verdict +
        " · step a · confidence 0.8 · source local-runtime:codex · Missing service  [31m",
    ]);
  }
);
it("prints unavailable judge metadata explicitly", () => {
  const lines: string[] = [];
  new TerminalReporter(plan, (line) => lines.push(line)).event(
    event(1, 0, {
      kind: "judge_result",
      step: "a",
      condition: "Summary",
      result: { verdict: "inconclusive", evidence: {} },
    })
  );
  expect(lines[0]).toContain("confidence unavailable · source unavailable · No reason recorded");
});

it("shows pending review cache warnings with their lane and step, stripping terminal controls", () => {
  const lines: string[] = [];
  const reporter = new TerminalReporter(plan, (line) => lines.push(line));
  reporter.event(
    event(1, 0, {
      kind: "cache_warning",
      actor: "alice",
      step: "a",
      message: "A healed version is pending review\nContinue with the agent",
    })
  );
  reporter.event(event(2, 1, { kind: "cache_warning", message: "Cache write failed" }));
  expect(lines).toEqual([
    "    alice · cache warning · step a · A healed version is pending review Continue with the agent",
    "    cache warning · Cache write failed",
  ]);
});

it("summarizes every review batch with unresolved items, failures and findings, then resets", () => {
  const lines: string[] = [];
  const reporter = new TerminalReporter(plan, (line) => lines.push(line));
  const check = {
    actor: "alice",
    step: "a",
    item: "wait",
    status: "unknown",
    reason: "No result\n",
    eventSeqs: [],
    shots: [],
  };
  reporter.event(
    event(1, 0, {
      kind: "reviewer_result",
      originalVerdict: "passed",
      verdict: "inconclusive",
      result: { status: "incomplete", reason: "Unknown wait", checks: [check], findings: [] },
    })
  );
  reporter.event(
    event(2, 0, {
      kind: "reviewer_result",
      originalVerdict: "passed",
      verdict: "inconclusive",
      result: {
        status: "completed",
        reason: "Checked",
        checks: [{ ...check, status: "fail" }],
        findings: [
          {
            actor: "bob",
            step: "b",
            severity: "low",
            category: "other",
            description: "Unclear feedback\u001b",
            eventSeqs: [],
            shots: [],
          },
        ],
      },
    })
  );
  reporter.event(event(3, 0, { kind: "run_finished", verdict: "inconclusive" }));
  expect(lines.join("\n")).toContain("alice/a · wait: unknown · No result ");
  expect(lines.join("\n")).toContain("alice/a · wait: fail");
  expect(lines.join("\n")).toContain("low · other · bob/b: Unclear feedback ");
  expect(lines.join("\n")).toContain(
    "Reviewer summary · 1 completed · 1 incomplete · 0 skipped · unresolved: alice/a: wait"
  );
  lines.length = 0;
  reporter.event(event(4, 0, { kind: "run_finished", verdict: "passed" }));
  expect(lines).toEqual(["    passed · 0 actions · 0.0s"]);
});
