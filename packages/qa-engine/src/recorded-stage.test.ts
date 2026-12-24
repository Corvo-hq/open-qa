import { describe, expect, it } from "vitest";
import type { StageClient } from "./ports";
import type { ExpectRequest, ExpectResponse, RunEvent } from "./protocol";
import { StageRecorder } from "./recorded-stage";
import type { UnsequencedRunEvent } from "./run-log";
import { FakeStage } from "./testing";

function recorder() {
  const logged: UnsequencedRunEvent[] = [];
  const forwarded: RunEvent[] = [];
  const stage = new FakeStage();
  const recording = new StageRecorder(
    (event) => logged.push(event),
    (event) => forwarded.push(event)
  );
  const echoes = async () => {
    const result: RunEvent[] = [];
    for await (const event of stage.events(0)) result.push(event);
    return result;
  };
  return { logged, forwarded, stage, recording, echoes };
}
const request = { actor: "visitor", view: "web", type: "page", url: "https://a.test/" } as const;

describe("StageRecorder", () => {
  it.each([false, true])(
    "keeps fired and skew warning events once with early echo: %s",
    async (early) => {
      const { logged, forwarded, stage, recording } = recorder();
      const response = {
        barrier: "send",
        actions: [
          { actor: "alice", step: "send/alice", tool: "web_click", startedAt: 0, ok: true },
          { actor: "bob", step: "send/bob", tool: "web_click", startedAt: 101, ok: true },
        ],
        maxSkewMs: 101,
      };
      const fired: RunEvent = {
        seq: 1,
        t: 102,
        kind: "together_fired",
        by: "conductor",
        ...response,
      };
      const warning: RunEvent = {
        seq: 2,
        t: 102,
        kind: "together_warning",
        by: "conductor",
        barrier: "send",
        maxSkewMs: 101,
        message: "Together release exceeded 100ms",
      };
      stage.fire = async () => response;
      if (early) {
        recording.echo(fired);
        recording.echo(warning);
      }
      await recording.wrap(stage, "conductor").fire({ barrier: "send", actors: ["alice", "bob"] });
      if (!early) {
        recording.echo(fired);
        recording.echo(warning);
      }
      expect([...logged, ...forwarded].map((event) => event.kind)).toEqual([
        "together_fired",
        "together_warning",
      ]);
    }
  );
  it("keeps the conductor's copy when the stage's copy arrives later", async () => {
    const { logged, forwarded, stage, recording, echoes } = recorder();
    await recording.wrap(stage, "conductor").openView(request);
    for (const event of await echoes()) recording.echo(event);
    expect(logged.map((event) => event.kind)).toEqual(["view_opened"]);
    expect(forwarded).toEqual([]);
  });

  it("keeps the stage's copy when it arrives before the response", async () => {
    const { logged, forwarded, stage, recording } = recorder();
    const wrapped = recording.wrap(stage, "hook");
    recording.echo({ ...request, seq: 1, t: 0, by: "conductor", kind: "view_opened" });
    await wrapped.openView(request);
    expect(forwarded.map((event) => event.kind)).toEqual(["view_opened"]);
    expect(logged).toEqual([]);
  });

  it("forwards stage events nobody reconstructed", () => {
    const { forwarded, recording } = recorder();
    recording.echo({ seq: 1, t: 0, by: "conductor", kind: "view_closed", view: "web" });
    expect(forwarded).toHaveLength(1);
  });

  it("pairs isolation metadata and a close timeout with their stage echoes", async () => {
    const { stage, recording, logged, forwarded } = recorder();
    stage.openView = async () => ({ ...request, isolation: "context" });
    stage.closeView = async () => ({ view: "web", closed: true, reason: "context_close_timeout" });
    const client = recording.wrap(stage, "conductor");
    await client.openView(request);
    recording.echo({
      ...request,
      seq: 1,
      t: 0,
      by: "conductor",
      kind: "view_opened",
      isolation: "context",
    });
    await client.closeView({ view: "web" });
    recording.echo({
      view: "web",
      seq: 2,
      t: 1,
      by: "conductor",
      kind: "view_closed",
      reason: "context_close_timeout",
    });
    expect(forwarded).toEqual([]);
    expect(logged).toMatchObject([
      { kind: "view_opened", isolation: "context" },
      { kind: "view_closed", reason: "context_close_timeout" },
    ]);
  });

  it("logs the recording stop that closing a recording view causes", async () => {
    const { logged, stage, recording } = recorder();
    const wrapped = recording.wrap(stage, "conductor");
    await wrapped.openView(request);
    await wrapped.recordStart({ views: ["web"] });
    await wrapped.closeView({ view: "web" });
    await wrapped.openView(request);
    await wrapped.closeView({ view: "web" });
    expect(logged.map((event) => event.kind)).toEqual([
      "view_opened",
      "record_started",
      "record_stopped",
      "view_closed",
      "view_opened",
      "view_closed",
    ]);
  });
  it("pairs concurrent expectations with their own copies, whatever the arrival order", async () => {
    const { logged, forwarded, stage, recording } = recorder();
    const answers = new Map<string, (result: ExpectResponse) => void>();
    // Answers each expectation only when the test says so.
    const slow: StageClient = new Proxy(stage, {
      get: (target, property, receiver) =>
        property === "expect"
          ? (request: ExpectRequest) =>
              new Promise<ExpectResponse>((resolve) =>
                answers.set(String(request.condition.matches), resolve)
              )
          : Reflect.get(target, property, receiver),
    });
    const wrapped = recording.wrap(slow, "hook");
    const condition = (matches: string) => ({ type: "web.url", matches, view: "web" });
    const passA: ExpectResponse = { passed: true, evidence: { url: "/a" } };
    const failB: ExpectResponse = { passed: false, evidence: { url: "/a" }, reason: "not /b" };
    const echo = (matches: string, result: ExpectResponse, seq: number): RunEvent => ({
      seq,
      t: 0,
      by: "conductor",
      kind: "expect_result",
      actor: "visitor",
      view: "web",
      condition: condition(matches),
      result,
    });
    const a = wrapped.expect({ actor: "visitor", view: "web", condition: condition("A") });
    const b = wrapped.expect({ actor: "visitor", view: "web", condition: condition("B") });
    recording.echo(echo("A", passA, 1));
    answers.get("B")!(failB);
    await b;
    answers.get("A")!(passA);
    await a;
    recording.echo(echo("B", failB, 2));

    const results = [...logged, ...forwarded].map((event) =>
      event.kind === "expect_result"
        ? `${String(event.condition.matches)}:${event.result.passed}`
        : event.kind
    );
    expect(results.sort()).toEqual(["A:true", "B:false"]);
  });

  it("uses the stage's redacted condition to log and deduplicate expectation results", async () => {
    const { logged, forwarded, stage, recording } = recorder();
    const condition = { type: "http.status", url: "https://a.test/status" };
    const result = { passed: false, evidence: { actual: 403 }, reason: "Status mismatch" };
    stage.expect = async () => ({ ...result, condition });
    expect(
      await recording.wrap(stage, "conductor").expect({
        actor: "visitor",
        view: "web",
        condition: { ...condition, url: "https://a.test/status?token=private-value" },
      })
    ).toEqual(result);
    recording.echo({
      kind: "expect_result",
      by: "conductor",
      seq: 1,
      t: 0,
      actor: "visitor",
      view: "web",
      condition,
      result,
    });
    expect(logged).toHaveLength(1);
    expect(forwarded).toEqual([]);
    expect(JSON.stringify(logged)).not.toContain("private-value");
  });

  it("keeps each of two identical results once", async () => {
    const { logged, stage, recording, echoes } = recorder();
    const wrapped = recording.wrap(stage, "conductor");
    await wrapped.openView(request);
    await wrapped.closeView({ view: "web" });
    await wrapped.openView(request);
    for (const event of await echoes()) recording.echo(event);
    expect(logged.map((event) => event.kind)).toEqual([
      "view_opened",
      "view_closed",
      "view_opened",
    ]);
  });
});
