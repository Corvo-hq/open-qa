import { expect, it } from "vitest";
import { CLEANUP_ACTIONS, createRunState, transitionRun, type RunState } from "./run-state";
import { createStepState, transitionStep } from "./step-state";
import { FakeClock, FakeExecutor, FakeStage, ScriptedRuntime } from "./testing";

it.each(["passed", "failed", "timeout", "cancel", "teardown_error"] as const)(
  "drives fake resources through cleanup after %s",
  async (scenario) => {
    const clock = new FakeClock();
    const executor = new FakeExecutor();
    const stage = new FakeStage(clock, [
      { passed: scenario !== "failed", evidence: {} },
      { passed: false, evidence: {} },
    ]);
    const runtime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
    let run = createRunState({ now: clock.now(), timeoutMs: 100 });
    const cleanups: string[] = [];
    const verdicts: string[] = [];
    while (run.phase !== "finished") {
      const attempt = run.attempt;
      run = transitionRun(run, { type: "start" }, clock.now());
      const handle = await executor.provision({
        runId: `r${attempt}`,
        placement: "local-host",
        actors: ["alice"],
      });
      run = transitionRun(run, { type: "stage_ready" }, clock.now());
      run = transitionRun(run, { type: "lease_acquired" }, clock.now());
      await stage.openView({
        actor: "alice",
        view: "page",
        type: "page",
        url: "https://example.com",
      });
      await stage.recordStart({ views: "all" });
      run = transitionRun(run, { type: "setup_done" }, clock.now());
      const session = await runtime.start({
        actor: "alice",
        mcp: { url: handle.endpoint, token: handle.actorTokens.alice! },
        system: "Test actor",
      });
      let step = transitionStep(createStepState(), { type: "start" });
      if (scenario === "timeout" || scenario === "cancel") {
        clock.advance(scenario === "timeout" ? 100 : 25);
        run = transitionRun(run, { type: scenario === "timeout" ? "tick" : "cancel" }, clock.now());
      } else {
        for await (const event of session.turn("Complete the step")) {
          if (event.kind === "turn_end") step = transitionStep(step, { type: "step_done" });
        }
        const result = await stage.expect({
          actor: "alice",
          view: "page",
          step: "s1",
          condition: { type: "visible" },
        });
        step = transitionStep(step, { type: "expect", result });
        run = transitionRun(run, { type: "steps_done" }, clock.now());
        run = transitionRun(run, { type: "judged", steps: [step], judges: [] }, clock.now());
      }
      expect(run.phase).toBe("cleanup");
      if (run.phase === "cleanup") verdicts.push(run.outcome);
      // The conductor owns I/O and acknowledges each action only after it settles.
      for (const action of CLEANUP_ACTIONS) {
        let error: string | undefined;
        try {
          if (action === "teardown") {
            await session.close();
            await stage.recordStop({ views: "all" });
            await stage.closeView({ view: "page" });
            if (scenario === "teardown_error") throw new Error("Teardown failed");
          }
          if (action === "flush_artifacts")
            await stage.flushArtifacts({ destination: { type: "directory", path: "/artifacts" } });
          if (action === "dispose_stage") await handle.asyncDispose();
        } catch (cause) {
          error = cause instanceof Error ? cause.message : "Cleanup failed";
        }
        cleanups.push(`${attempt}:${action}`);
        run = transitionRun(run, { type: "cleanup_done", action, error }, clock.now());
      }
      if (run.phase === "queued") expect(attempt).toBe(1);
    }
    const attempts = scenario === "failed" ? [1, 2] : [1];
    expect(cleanups).toEqual(
      attempts.flatMap((attempt) => CLEANUP_ACTIONS.map((action) => `${attempt}:${action}`))
    );
    expect(stage.views.size).toBe(0);
    expect(stage.flushRequests).toHaveLength(attempts.length);
    expect(executor.handles).toHaveLength(attempts.length);
    expect(runtime.sessions.every((session) => session.closed)).toBe(true);
    expect(executor.handles.every((handle) => handle.disposeCount === 1)).toBe(true);
    if (scenario === "failed")
      expect(run).toMatchObject({
        phase: "finished",
        verdict: "failed",
        attempt: 2,
        previousAttempts: [{ verdict: "failed" }],
      });
    else
      expect(run).toMatchObject({
        phase: "finished",
        verdict: scenario === "cancel" ? "canceled" : scenario === "passed" ? "passed" : "error",
      });
    expect(verdicts).toEqual(
      attempts.map(() =>
        scenario === "teardown_error"
          ? "passed"
          : scenario === "timeout"
            ? "error"
            : scenario === "cancel"
              ? "canceled"
              : scenario
      )
    );
  }
);

it("accepts exactly the next cleanup action without mutating the input", () => {
  let run: RunState = transitionRun(createRunState({ now: 0 }), { type: "error" }, 0);
  for (const expected of CLEANUP_ACTIONS) {
    if (run.phase !== "cleanup") throw new Error("Expected cleanup");
    Object.freeze(run.pendingCleanup);
    Object.freeze(run.cleanupErrors);
    Object.freeze(run);
    for (const action of CLEANUP_ACTIONS.filter((action) => action !== expected)) {
      expect(() => transitionRun(run, { type: "cleanup_done", action }, 0)).toThrow(
        "Invalid cleanup action"
      );
    }
    const previous = run;
    run = transitionRun(run, { type: "cleanup_done", action: expected }, 0);
    expect(previous.pendingCleanup[0]).toBe(expected);
  }
  expect(run).toMatchObject({ phase: "finished", verdict: "error" });
});
