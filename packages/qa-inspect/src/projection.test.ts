import { expect, it } from "vitest";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { projectRun, projectStatus } from "./index";

it("retains unknown message pricing when a later charge supplies a known subtotal", () => {
  const events: RunEvent[] = [
    {
      kind: "usage",
      seq: 1,
      t: 0,
      by: "agent",
      inputTokens: 10,
      outputTokens: 2,
      costUnknown: true,
    },
    { kind: "usage", seq: 2, t: 1, by: "agent", inputTokens: 20, outputTokens: 3, costUsd: 0.25 },
  ];
  expect(projectRun(events).usage).toEqual({
    inputTokens: 30,
    outputTokens: 5,
    costUsd: 0.25,
    costUnknown: true,
  });
  expect(projectRun(events.slice(0, 1)).usage).toMatchObject({ costUsd: null, costUnknown: true });
  expect(projectRun(events.slice(1)).usage).toEqual({
    inputTokens: 20,
    outputTokens: 3,
    costUsd: 0.25,
  });
});

it.each(["passed", "failed", "error", "inconclusive", "canceled"])(
  "prefers terminal %s over phase",
  (verdict) => {
    expect(projectStatus({ verdict, phase: "running", live: true }).status).toBe(verdict);
  }
);
it.each([
  ["queued", "queued"],
  ["provisioning", "preparing"],
  ["leasing", "preparing"],
  ["setup", "preparing"],
  ["running", "running"],
  ["judging", "checking"],
  ["cleanup", "cleaning-up"],
])("maps trusted phase %s", (phase, status) => {
  expect(projectStatus({ phase, live: true }).status).toBe(status);
  expect(projectStatus({ phase }).status).toBe("incomplete");
});
it("distinguishes absent, unknown, missing and contradictory results", () => {
  expect(projectStatus({}).status).toBe("incomplete");
  expect(projectStatus({ verdict: "future" }).status).toBe("unknown");
  expect(projectStatus({ phase: "future", live: true }).status).toBe("unknown");
  expect(projectStatus({ phase: "finished" }).status).toBe("result-unavailable");
  expect(projectStatus({ verdict: "passed", eventVerdict: "failed" })).toMatchObject({
    status: "inconsistent",
    sources: { verdict: "passed", eventVerdict: "failed" },
  });
});
it("separates step start, end, failure and default run positioning", () => {
  const events: RunEvent[] = [
    { kind: "step_started", seq: 1, t: 100, by: "conductor", actor: "alice", step: "order" },
    {
      kind: "step_finished",
      seq: 2,
      t: 300,
      by: "conductor",
      actor: "alice",
      step: "order",
      status: "failed",
    },
    { kind: "run_finished", seq: 3, t: 400, by: "conductor", verdict: "failed" },
  ];
  expect(projectRun(events)).toMatchObject({
    initialTime: 300,
    steps: [{ start: 100, end: 300, failure: 300, seek: 100 }],
  });
  expect(projectRun(events.slice(0, 1))).toMatchObject({
    initialTime: 0,
    steps: [{ end: null, failure: null, status: "incomplete" }],
  });
});
it("keeps actor and attempt boundaries when gathering step evidence", () => {
  const events: RunEvent[] = [
    { kind: "step_started", seq: 1, t: 1, by: "conductor", actor: "alice", step: "s" },
    { kind: "step_started", seq: 2, t: 2, by: "conductor", actor: "bob", step: "s" },
    {
      kind: "step_finished",
      seq: 3,
      t: 3,
      by: "conductor",
      actor: "bob",
      step: "s",
      status: "failed",
    },
    { kind: "step_started", seq: 4, t: 4, by: "conductor", actor: "alice", step: "s" },
    {
      kind: "step_finished",
      seq: 5,
      t: 5,
      by: "conductor",
      actor: "alice",
      step: "s",
      status: "passed",
    },
  ];
  expect(projectRun(events).steps.map((step) => step.end)).toEqual([null, 3, 5]);
});

it("preserves conflicting terminal event sources for Details", () => {
  const projection = projectRun([
    { kind: "run_finished", by: "conductor", t: 1, seq: 1, verdict: "failed" },
    { kind: "run_finished", by: "conductor", t: 2, seq: 2, verdict: "passed" },
  ]);
  expect(projection.status).toMatchObject({
    status: "inconsistent",
    sources: { eventVerdicts: ["failed", "passed"] },
  });
});

it("shares actorless evidence without letting an actorless finish close actor attempts", () => {
  const events: RunEvent[] = [
    { kind: "step_started", seq: 1, t: 1, by: "conductor", actor: "alice", step: "s" },
    { kind: "step_started", seq: 2, t: 2, by: "conductor", actor: "bob", step: "s" },
    {
      kind: "action",
      seq: 3,
      t: 3,
      by: "agent",
      actor: "alice",
      step: "s",
      tool: "click",
      args: {},
      ok: true,
      ms: 1,
    },
    {
      kind: "judge_result",
      seq: 4,
      t: 4,
      by: "conductor",
      step: "s",
      condition: "shared",
      result: { verdict: "passed", reason: "Matched", evidence: {} },
    },
    { kind: "step_finished", seq: 5, t: 5, by: "conductor", step: "s", status: "failed" },
    {
      kind: "step_finished",
      seq: 6,
      t: 6,
      by: "conductor",
      actor: "bob",
      step: "s",
      status: "passed",
    },
    { kind: "step_started", seq: 7, t: 7, by: "conductor", actor: "alice", step: "s" },
    {
      kind: "judge_result",
      seq: 8,
      t: 8,
      by: "conductor",
      step: "s",
      condition: "retry",
      result: { verdict: "failed", reason: "Missing", evidence: {} },
    },
    {
      kind: "step_finished",
      seq: 9,
      t: 9,
      by: "conductor",
      actor: "alice",
      step: "s",
      status: "failed",
    },
  ];
  const steps = projectRun(events).steps;
  expect(
    steps.map((step) => ({ end: step.end, actions: step.actions, methods: step.methods }))
  ).toEqual([
    { end: null, actions: 1, methods: ["agent"] },
    { end: 6, actions: 0, methods: [] },
    { end: 9, actions: 0, methods: [] },
  ]);
  expect(steps.map((step) => step.evidence.map((event) => event.seq))).toEqual([[4], [4], [8]]);
});

it("requires trusted live state for an unfinished step and preserves missing times", () => {
  const events: RunEvent[] = [
    { kind: "run_phase", by: "conductor", seq: 1, t: 0, phase: "running" },
    { kind: "step_started", by: "conductor", seq: 2, t: 10, actor: "alice", step: "s" },
  ];
  expect(projectRun(events, { live: true }).steps[0]?.status).toBe("running");
  expect(projectRun(events).steps[0]).toMatchObject({
    status: "incomplete",
    end: null,
    failure: null,
    duration: null,
  });
  expect(projectRun([], { verdict: "inconclusive", reason: "No observation" })).toMatchObject({
    duration: null,
    reason: "No observation",
    initialTime: 0,
  });
});

it("does not give conflicting terminal sources a single verdict", () => {
  const events: RunEvent[] = [
    { kind: "run_finished", by: "conductor", t: 1, seq: 1, verdict: "passed" },
  ];
  expect(projectRun(events, { verdict: "failed" })).toMatchObject({
    verdict: null,
    status: { status: "inconsistent" },
  });
  expect(
    projectRun([...events, { ...events[0]!, kind: "run_finished", verdict: "failed", seq: 2 }])
      .verdict
  ).toBeNull();
});

it("projects every healing result with its own identity and preserves cache token counts", () => {
  const events: RunEvent[] = [
    {
      kind: "run_phase",
      seq: 1,
      t: 0,
      by: "conductor",
      phase: "queued",
      runtime: "claude-code",
      modelAccess: "login",
    },
    {
      kind: "usage",
      seq: 2,
      t: 10,
      by: "agent",
      inputTokens: 12,
      outputTokens: 3,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      costUsd: 0.25,
      costUnknown: true,
    },
    {
      kind: "heal_result",
      seq: 3,
      t: 20,
      by: "conductor",
      actor: "alice",
      step: "login",
      sourceVersion: 1,
      version: 2,
      mode: "review",
      outcome: "passed",
      cache: "pending",
      beforeShot: "shots/before.png",
      shot: "shots/after.png",
      runtime: "pi",
      model: "demo-model",
      modelAccess: "env",
    },
    {
      kind: "heal_result",
      seq: 4,
      t: 30,
      by: "conductor",
      actor: "bob",
      step: "login",
      sourceVersion: 2,
      mode: "auto",
      outcome: "failed",
      cache: "unavailable",
    },
  ];
  expect(projectRun(events)).toMatchObject({
    runtime: "claude-code",
    modelAccess: "login",
    usage: { cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: 0.25, costUnknown: true },
    heals: [
      {
        seq: 3,
        runtime: "pi",
        model: "demo-model",
        modelAccess: "env",
        cache: "pending",
        version: 2,
        beforeShot: "shots/before.png",
      },
      { seq: 4, runtime: null, model: null, modelAccess: null, outcome: "failed" },
    ],
  });
});
