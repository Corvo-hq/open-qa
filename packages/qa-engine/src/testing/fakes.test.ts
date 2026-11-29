import { expect, it } from "vitest";
import { FakeClock, FakeExecutor, FakeStage, MemoryRunStore, ScriptedRuntime } from "./index";
import type { AgentEvent } from "../index";

const view = {
  actor: "alice",
  view: "alice.web",
  type: "page" as const,
  url: "https://example.com",
};
const start = {
  actor: "alice",
  mcp: { url: "http://stage/mcp", token: "test-only" },
  system: "Test",
};
const usage = { kind: "usage", inputTokens: 1, outputTokens: 2 } as const;
const finish = { kind: "turn_end", reason: "done" } as const;

it("retains semantic evidence and isolates mutable points in fake event history", async () => {
  const stage = new FakeStage();
  const target = {
    layer: "semantic" as const,
    ref: "e2",
    role: "button",
    name: "Save",
    label: "Save",
    point: { x: 10, y: 20 },
    viewport: { width: 1568, height: 980 },
  };
  stage.append({
    by: "agent",
    actor: "alice",
    view: view.view,
    step: "save",
    kind: "action",
    tool: "web_click",
    args: { ref: "e2" },
    ok: true,
    ms: 1,
    target,
  });
  target.point.x = 999;
  const events = [];
  for await (const event of stage.events(0)) events.push(event);
  expect(events[0]).toMatchObject({ step: "save", target: { ...target, point: { x: 10, y: 20 } } });
});
async function collect(events: AsyncIterable<AgentEvent>) {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

it("records stage provisioning and idempotent disposal", async () => {
  const executor = new FakeExecutor();
  const spec = { runId: "r1", placement: "local-host" as const, actors: ["alice"] };
  const handle = await executor.provision(spec);
  await handle.asyncDispose();
  await handle.asyncDispose();
  expect(executor.provisions).toEqual([spec]);
  expect(executor.handles[0]?.disposed).toBe(true);
  expect(executor.handles[0]?.disposeCount).toBe(1);
});

it("runs scripted tool calls and successive turns", async () => {
  const calls: string[] = [];
  const runtime = new ScriptedRuntime(
    [
      [{ kind: "tool_call", id: "call1", tool: "web_click", args: { ref: "e1" } }, usage, finish],
      [{ kind: "text", text: "Finished" }, usage, finish],
    ],
    async (call) => {
      calls.push(call.tool);
      return { ok: true, data: {}, ms: 1 };
    }
  );
  const session = await runtime.start(start);
  expect((await collect(session.turn("click")))[0]).toMatchObject({ result: { ok: true } });
  expect(await collect(session.turn("report"))).toEqual([
    { kind: "text", text: "Finished" },
    usage,
    finish,
  ]);
  expect(calls).toEqual(["web_click"]);
  expect(runtime.sessions[0]?.instructions).toEqual(["click", "report"]);
  expect(runtime.starts[0]?.access).toEqual({ mode: "inherit-login" });
  await session.close();
  await expect(collect(session.turn("closed"))).rejects.toThrow("closed");
});

it("turns abort into a terminal agent event", async () => {
  const runtime = new ScriptedRuntime([[{ kind: "text", text: "pending" }, usage, finish]]);
  const session = await runtime.start(start);
  const controller = new AbortController();
  const stream = session.turn("cancel", controller.signal)[Symbol.asyncIterator]();
  expect((await stream.next()).value).toEqual({ kind: "text", text: "pending" });
  controller.abort();
  expect((await stream.next()).value?.kind).toBe("usage");
  expect((await stream.next()).value).toMatchObject({ kind: "turn_end", reason: "error" });
  expect((await stream.next()).done).toBe(true);
});

it("returns configured expectations and resumes stage events without duplicates", async () => {
  const stage = new FakeStage(new FakeClock(5), [
    { passed: false, evidence: { missing: "button" } },
  ]);
  await stage.openView(view);
  expect(
    await stage.expect({
      actor: "alice",
      view: view.view,
      condition: { type: "web.visible", text: "button" },
    })
  ).toEqual({ passed: false, evidence: { missing: "button" } });
  const full = [];
  for await (const event of stage.events(0)) full.push(event);
  const resumed = [];
  for await (const event of stage.events(1)) resumed.push(event);
  expect(full.map((event) => [event.seq, event.t])).toEqual([
    [1, 5],
    [2, 5],
  ]);
  expect(resumed).toEqual(full.slice(1));
  expect(await stage.recordStart({ views: [view.view] })).toEqual({
    format: "rrweb",
    recordings: [{ view: view.view, index: `views/${view.view}/index.json` }],
  });
});

it("stores immutable event history and rejects out-of-order appends atomically", async () => {
  const store = new MemoryRunStore();
  await store.createRun({ id: "r1", flow: "smoke", startedAt: 0 });
  const event = {
    seq: 1,
    t: 0,
    by: "system" as const,
    kind: "run_phase" as const,
    phase: "queued" as const,
  };
  await store.appendEvents("r1", [event]);
  event.seq = 99;
  await expect(
    store.appendEvents("r1", [
      { ...event, seq: 2 },
      { ...event, seq: 2 },
    ])
  ).rejects.toThrow("sequence");
  expect(store.getRun("r1")?.events.map((item) => item.seq)).toEqual([1]);
  const snapshot = store.getRun("r1")!;
  snapshot.events.length = 0;
  expect(store.getRun("r1")?.events).toHaveLength(1);
  await store.finishRun("r1", { verdict: "passed", finishedAt: 10 });
  await expect(store.appendEvents("r1", [{ ...event, seq: 2 }])).rejects.toThrow("finished");
});

it("stops recording before closing a recorded view", async () => {
  const stage = new FakeStage();
  await stage.openView(view);
  const recording = await stage.recordStart({ views: [view.view] });
  await stage.closeView({ view: view.view });
  const events = [];
  for await (const event of stage.events(0)) events.push(event);
  expect(events.map((event) => event.kind)).toEqual([
    "view_opened",
    "record_started",
    "record_stopped",
    "view_closed",
  ]);
  expect(events[2]).toMatchObject({
    view: view.view,
    format: "rrweb",
    index: recording.recordings[0]!.index,
  });
  expect((await stage.recordStop({ views: "all" })).recordings).toEqual([]);
});

it("preserves a completed tool call when cancellation arrives before it is yielded", async () => {
  const controller = new AbortController();
  const call = { kind: "tool_call", id: "executed", tool: "click", args: {} } as const;
  let executed = false;
  const runtime = new ScriptedRuntime(
    [[call, { kind: "text", text: "must not run" }]],
    async () => {
      executed = true;
      // Let the tool result win the race, then abort before turn() resumes.
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return { ok: true, data: {}, ms: 1 };
    }
  );
  const events = await collect((await runtime.start(start)).turn("click", controller.signal));
  expect(executed).toBe(true);
  expect(events[0]).toEqual({ ...call, result: { ok: true, data: {}, ms: 1 } });
  expect(events.map((event) => event.kind)).toEqual(["tool_call", "usage", "turn_end"]);
  expect(events.at(-1)).toMatchObject({ reason: "error" });
});

it("advances a fake monotonic clock without real time", () => {
  const clock = new FakeClock();
  expect(clock.now()).toBe(0);
  clock.advance(123);
  expect(clock.now()).toBe(123);
  expect(() => clock.advance(-1)).toThrow();
});

it("ends a turn with error when a scripted tool fails", async () => {
  const runtime = new ScriptedRuntime(
    [[{ kind: "tool_call", id: "1", tool: "fail", args: {} }]],
    async () => {
      throw new Error("Tool failed");
    }
  );
  const events = await collect((await runtime.start(start)).turn("fail"));
  expect(events).toEqual([
    { kind: "usage", inputTokens: 0, outputTokens: 0 },
    { kind: "turn_end", reason: "error", message: "Tool failed" },
  ]);
});

it("cancels an in-flight tool even when its handler is pending", async () => {
  let entered: (() => void) | undefined;
  const running = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const runtime = new ScriptedRuntime(
    [[{ kind: "tool_call", id: "1", tool: "wait", args: {} }]],
    async () => {
      entered?.();
      return new Promise(() => {});
    }
  );
  const session = await runtime.start(start);
  const controller = new AbortController();
  const events = collect(session.turn("wait", controller.signal));
  await running;
  controller.abort();
  const canceled = await events;
  expect(canceled[0]).toMatchObject({ kind: "tool_call", id: "1", tool: "wait" });
  expect(canceled.at(-1)).toMatchObject({ kind: "turn_end", reason: "error" });
  await session.close();
});

it("keeps expectations and history isolated from callers", async () => {
  const stage = new FakeStage(new FakeClock(), [{ passed: true, evidence: {} }]);
  await expect(
    stage.expect({ actor: "alice", view: "missing", condition: { type: "web.url" } })
  ).rejects.toThrow("Unknown view");
  await stage.openView(view);
  await expect(
    stage.expect({ actor: "bob", view: view.view, condition: { type: "web.url" } })
  ).rejects.toThrow("own view");
  const result = await stage.expect({
    actor: "alice",
    view: view.view,
    condition: { type: "web.url" },
  });
  result.passed = false;
  const events = [];
  for await (const event of stage.events(0)) events.push(event);
  expect(events.at(-1)).toMatchObject({ result: { passed: true } });
  await expect(
    stage.expect({ actor: "alice", view: view.view, condition: { type: "web.url" } })
  ).rejects.toThrow("configured expect");
});
