import { afterEach, expect, it } from "vitest";
import { FakeClock, FakeStage, stageClientContract } from "@corvo/qa-engine/testing";
import type { DriverContext, StageDrivers } from "./drivers";
import type { RunningStage } from "./server";
import { startTestStage, TEST_TOKENS, TestStageClient } from "./test-stage-client";

// Drivers that run FakeStage and copy each event it appends into the stage's
// log, so the server's HTTP behavior can be compared with the fake's.
function fakeStageDrivers(fake: FakeStage): StageDrivers {
  let copied = 0;
  function via<Request, Response>(call: (request: Request) => Promise<Response>) {
    return async (request: Request, { emit }: DriverContext): Promise<Response> => {
      const response = await call(request);
      for await (const { seq, t: _t, ...event } of fake.events(copied)) {
        emit(event);
        copied = seq;
      }
      return response;
    };
  }
  return {
    openView: via((request) => fake.openView(request)),
    renderView: via((request) => fake.renderView(request)),
    setStep: via((request) => fake.setStep(request)),
    closeView: via((request) => fake.closeView(request)),
    expect: via((request) => fake.expect(request)),
    recordStart: via((request) => fake.recordStart(request)),
    recordStop: via((request) => fake.recordStop(request)),
    flushArtifacts: via((request) => fake.flushArtifacts(request)),
  };
}

let stage: RunningStage | undefined;
afterEach(async () => {
  await stage?.close();
  stage = undefined;
});

it.each([false, true])(
  "serves the StageClient contract with redacted condition: %s",
  async (redacted) => {
    const clock = new FakeClock();
    const fake = new FakeStage(clock, [
      {
        passed: true,
        evidence: { seen: "ready" },
        ...(redacted && { condition: { type: "web.visible", text: "***" } }),
      },
    ]);
    stage = await startTestStage({ clock, drivers: fakeStageDrivers(fake) });

    await stageClientContract(new TestStageClient(stage.url, TEST_TOKENS.conductorToken), {
      view: { actor: "alice", view: "alice.web", type: "page", url: "https://example.com" },
      expect: {
        actor: "alice",
        view: "alice.web",
        condition: { type: "web.visible", text: "ready" },
      },
      passed: true,
      flush: { destination: { type: "directory", path: "contract-run" } },
    });

    expect(fake.stepRequests).toEqual([
      { actor: "alice", step: "contract-step", level: "pixel" },
      { actor: "alice", level: "semantic" },
    ]);
    expect(fake.currentSteps.has("alice")).toBe(false);
    const expected = [];
    for await (const event of fake.events(0)) expected.push(event);
    expect(expected.map((event) => event.kind)).toEqual([
      "view_opened",
      "expect_result",
      "record_started",
      "record_stopped",
      "view_closed",
    ]);
    expect(stage.log.after(0)).toEqual(expected);
  }
);
