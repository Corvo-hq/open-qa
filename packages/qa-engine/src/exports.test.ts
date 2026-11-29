import { expect, expectTypeOf, it } from "vitest";
import {
  DEFAULT_MODEL_ACCESS,
  createRunState,
  createStepState,
  transitionRun,
  transitionStep,
  deriveVerdict,
  type RunState,
  type StepState,
  type Executor,
  type AgentEvent,
  type StageClient,
  buildStepInstruction,
  runFlow,
  type ConductorDeps,
  type HookRunner,
} from "@corvo/qa-engine";
import { runEventSchema, type RunEvent } from "@corvo/qa-engine/protocol";
import { FakeExecutor, FakeStage, ScriptedRuntime } from "@corvo/qa-engine/testing";

it("resolves all three JIT entry points with public types", () => {
  expect(DEFAULT_MODEL_ACCESS).toEqual({ mode: "inherit-login" });
  expect(
    runEventSchema.parse({ seq: 1, t: 0, by: "system", kind: "run_phase", phase: "queued" }).kind
  ).toBe("run_phase");
  expectTypeOf<FakeExecutor>().toExtend<Executor>();
  expectTypeOf<FakeStage>().toExtend<StageClient>();
  expectTypeOf<AgentEvent["kind"]>().toEqualTypeOf<"text" | "tool_call" | "usage" | "turn_end">();
  expectTypeOf<RunEvent["seq"]>().toEqualTypeOf<number>();
  expect(new ScriptedRuntime([]).id).toBe("scripted");
});

it("exports state machines through the domain JIT entry point", () => {
  const step = transitionStep(createStepState(), { type: "start" });
  const run = transitionRun(createRunState({ now: 0 }), { type: "start" }, 0);
  expect(step.phase).toBe("agent");
  expect(run.phase).toBe("provisioning");
  expect(deriveVerdict([{ phase: "passed" }])).toBe("passed");
  expectTypeOf(run).toEqualTypeOf<RunState>();
  expectTypeOf(step).toEqualTypeOf<StepState>();
});

it("exports the conductor through the domain JIT entry point", () => {
  expect(typeof runFlow).toBe("function");
  expect(buildStepInstruction({ id: "s", do: "go" })).toBe("Step s:\ngo");
  expectTypeOf<ConductorDeps["hooks"]>().toEqualTypeOf<HookRunner>();
});
