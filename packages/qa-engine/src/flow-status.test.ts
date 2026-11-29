import { describe, expect, it } from "vitest";
import {
  acceptance,
  canRetire,
  isFirstRun,
  lifecycleOf,
  nextFlowStatus,
  runsOn,
  type FlowState,
} from "./flow-status";

describe("flow quarantine", () => {
  it("quarantines after three consecutive flaky executions", () => {
    let state: FlowState = { status: "active", flakyStreak: 0 };
    for (let i = 1; i <= 3; i++) {
      state = nextFlowStatus(state, "passed", "flaky");
      expect(state).toEqual({ status: i === 3 ? "quarantined" : "active", flakyStreak: i });
    }
  });
  it("resets the streak on a pass or another failure category", () => {
    for (const category of [null, "env", "agent", "test-case", "product-bug"] as const)
      expect(nextFlowStatus({ status: "active", flakyStreak: 2 }, "passed", category)).toEqual({
        status: "active",
        flakyStreak: 0,
      });
  });
  it("requires manual release even when a quarantined flow passes", () => {
    expect(nextFlowStatus({ status: "quarantined", flakyStreak: 3 }, "passed", null)).toEqual({
      status: "quarantined",
      flakyStreak: 0,
    });
  });
  it("does not count cancellation as a completed observation", () => {
    expect(nextFlowStatus({ status: "active", flakyStreak: 2 }, "canceled", null)).toEqual({
      status: "active",
      flakyStreak: 2,
    });
  });
});

describe("flow lifecycle", () => {
  const revision = "a".repeat(64);
  it("moves a draft to review after its first completed run", () => {
    expect(
      nextFlowStatus({ status: "draft", flakyStreak: 0 }, "failed", "flaky", revision)
    ).toEqual({ status: "review", flakyStreak: 0 });
    expect(isFirstRun("inconclusive", revision)).toBe(true);
  });
  it("keeps a draft when its run is canceled, errored or has no flow revision", () => {
    for (const [verdict, value] of [
      ["canceled", revision],
      ["error", revision],
      ["passed", undefined],
    ] as const) {
      expect(isFirstRun(verdict, value)).toBe(false);
      expect(nextFlowStatus({ status: "draft", flakyStreak: 0 }, verdict, null, value)).toEqual({
        status: "draft",
        flakyStreak: 0,
      });
    }
  });
  it("keeps a flow in review across later manual runs", () => {
    expect(
      nextFlowStatus({ status: "review", flakyStreak: 0 }, "passed", "flaky", revision)
    ).toEqual({ status: "review", flakyStreak: 0 });
  });
  it("never changes a retired flow", () => {
    expect(nextFlowStatus({ status: "retired", flakyStreak: 1 }, "failed", "flaky")).toEqual({
      status: "retired",
      flakyStreak: 1,
    });
  });
  it("treats a flow without a record as a draft", () => {
    expect(lifecycleOf(undefined, revision)).toBe("draft");
  });
  it("returns review to draft when the definition changed after its first run", () => {
    expect(lifecycleOf({ status: "review", firstRun: { revision } }, revision)).toBe("review");
    expect(lifecycleOf({ status: "review", firstRun: { revision } }, "b".repeat(64))).toBe("draft");
    expect(lifecycleOf({ status: "review", firstRun: null }, revision)).toBe("draft");
  });
  it("keeps stored states that do not depend on the definition", () => {
    for (const status of ["draft", "active", "quarantined", "retired"] as const)
      expect(lifecycleOf({ status, firstRun: null }, revision)).toBe(status);
  });
  it("runs drafts and reviews only on manual triggers and retired flows never", () => {
    expect(runsOn("draft", "manual")).toBe(true);
    expect(runsOn("review", "manual")).toBe(true);
    expect(runsOn("draft", "suite")).toBe(false);
    expect(runsOn("review", "suite")).toBe(false);
    expect(runsOn("active", "suite")).toBe(true);
    expect(runsOn("quarantined", "suite")).toBe(true);
    expect(runsOn("retired", "manual")).toBe(false);
    expect(runsOn("retired", "suite")).toBe(false);
  });
  it("accepts only a reviewed flow whose definition matches its first run", () => {
    expect(acceptance({ status: "review", firstRun: { revision } }, revision)).toEqual({
      ok: true,
    });
    expect(acceptance({ status: "review", firstRun: { revision } }, "b".repeat(64))).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(acceptance(undefined, revision)).toEqual({ ok: false, reason: "draft" });
    for (const status of ["draft", "active", "quarantined", "retired"] as const)
      expect(acceptance({ status, firstRun: null }, revision)).toEqual({
        ok: false,
        reason: status,
      });
  });
  it("retires only active or quarantined flows", () => {
    expect(canRetire("active")).toBe(true);
    expect(canRetire("quarantined")).toBe(true);
    for (const status of ["draft", "review", "retired"] as const)
      expect(canRetire(status)).toBe(false);
  });
});
