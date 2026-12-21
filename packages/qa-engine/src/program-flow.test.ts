import { describe, expect, expectTypeOf, it, vi } from "vitest";
import * as compiler from "./compile";
import { compile } from "./compile";
import { runFlow, type ConductorDeps } from "./conductor";
import { defineFlow, parseFlow, type FlowInput } from "./flow";
import { LaneScheduler } from "./lane-scheduler";
import type { ProgramContext } from "./program-flow";
import { ProviderRegistry } from "./providers";
import type { ReplayCache, ReplayCacheKey } from "./replay-cache";
import {
  FakeClock,
  FakeExecutor,
  FakeHooks,
  FakeStage,
  MemoryRunStore,
  ScriptedRuntime,
} from "./testing";

function fixture(passed = true, expects = 1) {
  const clock = new FakeClock();
  const stage = new FakeStage(clock, Array(expects).fill({ passed, evidence: {} }));
  const store = new MemoryRunStore();
  const runtime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
  let id = 0;
  const deps: ConductorDeps = {
    clock,
    store,
    runtime,
    executor: new FakeExecutor(),
    hooks: new FakeHooks(),
    connectStage: () => stage,
    placement: "local-host",
    retries: 0,
    leases: {
      acquire: async () => ({
        id: "lease-1",
        runId: "run-1",
        actor: "alice",
        resources: { telegram: { token: "fake-token", username: "qa_bot", chatId: "123" } },
        expiresAt: clock.now() + 3600000,
      }),
      release: async () => {},
    },
    ids: { next: (prefix) => `${prefix}-${++id}` },
    target: { url: "http://example.test" },
    brief: { qaMd: "" },
    artifacts: () => ({ type: "directory", path: "artifacts" }),
    eventGraceMs: 0,
  };
  return { stage, store, runtime, deps };
}

it("resolves blackboard variables saved by program tools in later tools and agent instructions", async () => {
  const f = fixture();
  const flow = defineFlow({
    key: "program.blackboard",
    name: "Program blackboard",
    story: "Saved values are available to later steps",
    actors: { alice: { views: ["web"] } },
    views: { web: { surface: "web" } },
    async run({ alice }) {
      await alice.tool("vars_set", { name: "code", value: "4821" });
      await alice.tool("view_text", { text: "{{vars.alice.code}}" });
      await alice.do("Read code {{vars.alice.code}}");
    },
  });
  expect((await runFlow(compile(parseFlow(flow)), f.deps)).verdict).toBe("passed");
  expect(f.stage.toolRequests[1].args).toMatchObject({ text: "4821" });
  expect(f.runtime.sessions[0].instructions[0]).toContain("Read code 4821");
});

it("forwards program signals to the lane scheduler", async () => {
  const sent = vi.spyOn(LaneScheduler.prototype, "signalSent");
  try {
    const f = fixture();
    const flow = defineFlow({
      key: "program.signal",
      name: "Program signal",
      story: "Program tools publish actor-scoped signals",
      actors: { alice: {} },
      views: {},
      async run({ alice }) {
        await alice.tool("signal_send", { name: "bound" });
      },
    });
    expect((await runFlow(compile(parseFlow(flow)), f.deps)).verdict).toBe("passed");
    expect(sent).toHaveBeenCalledExactlyOnceWith("alice.bound");
  } finally {
    sent.mockRestore();
  }
});

it("types and runs counted actor instances alongside single actors", async () => {
  const f = fixture();
  const flow = defineFlow({
    key: "program.count",
    name: "Counted program actors",
    story: "Expanded actors keep independent variables, views and personas",
    actors: {
      visitor: { count: 2, views: ["web"], persona: "Read the page carefully" },
      alice: { count: 1, views: ["web"] },
      bob: { views: ["web"] },
    },
    views: { web: { surface: "web" } },
    async run(ctx) {
      expectTypeOf<keyof typeof ctx>().toEqualTypeOf<
        "visitor-1" | "visitor-2" | "alice" | "bob" | "expect" | "together" | "signal"
      >();
      expectTypeOf<Parameters<typeof ctx.together>[0][number]["actor"]>().toEqualTypeOf<
        "visitor-1" | "visitor-2" | "alice" | "bob"
      >();
      expectTypeOf<Parameters<typeof ctx.expect.web.visible>[0]["actor"]>().toEqualTypeOf<
        "visitor-1" | "visitor-2" | "alice" | "bob" | undefined
      >();
      expect(Object.hasOwn(ctx, "visitor")).toBe(false);
      expect(Object.hasOwn(ctx, "visitor-3")).toBe(false);
      await ctx.together([
        { actor: "visitor-1", tool: "vars_set", args: { name: "code", value: "1" } },
        { actor: "visitor-2", tool: "vars_set", args: { name: "code", value: "2" } },
      ]);
      for (const actor of ["visitor-1", "visitor-2"] as const) {
        await ctx[actor].tool("view_text", { text: `{{vars.${actor}.code}}` });
        await ctx[actor].do(`Read {{vars.${actor}.code}}`);
      }
      await ctx.alice.tool("view_text", { text: "{{vars.visitor-2.code}}" });
      await ctx.bob.tool("view_list", {});
      await ctx.expect.web.visible({ actor: "visitor-2", view: "web", text: "2" });
    },
  });
  const plan = compile(parseFlow(flow));
  expect(plan.lanes.map(({ actor, spec }) => [actor, spec.count])).toEqual([
    ["visitor-1", 1],
    ["visitor-2", 1],
    ["alice", 1],
    ["bob", 1],
  ]);
  expect((await runFlow(plan, f.deps)).verdict).toBe("passed");
  expect(f.stage.toolRequests.filter(({ tool }) => tool === "view_text")).toEqual([
    { actor: "visitor-1", tool: "view_text", args: { text: "1", view: "visitor-1.web" } },
    { actor: "visitor-2", tool: "view_text", args: { text: "2", view: "visitor-2.web" } },
    { actor: "alice", tool: "view_text", args: { text: "2", view: "alice.web" } },
  ]);
  expect(f.runtime.starts.map(({ actor }) => actor)).toEqual(["visitor-1", "visitor-2"]);
  expect(f.runtime.starts.every(({ system }) => system.includes("Read the page carefully"))).toBe(
    true
  );
  expect(f.stage.expectRequests.at(-1)?.condition).toMatchObject({ view: "visitor-2.web" });
});

it("runs chat.burst through tools, an expectation and an agent turn with normal lifecycle events", async () => {
  const f = fixture();
  const flow = defineFlow({
    key: "chat.burst",
    name: "Chat burst",
    story: "Every burst message gets a reply.",
    actors: { alice: { lease: "telegram", views: ["tg"] } },
    views: { tg: { surface: "telegram" } },
    record: ["rrweb"],
    async run({ alice, expect }) {
      for (let i = 0; i < 5; i++)
        await alice.tool("telegram_send", { view: "tg", text: `Question ${i}` });
      await expect.telegram.message({ from: "bot", count: 5, within: "6m" });
      await alice.do("Mark the replies as helpful");
    },
  });
  const result = await runFlow(compile(parseFlow(flow)), f.deps);
  expect(result.verdict).toBe("passed");
  expect(f.stage.toolRequests).toHaveLength(5);
  expect(f.stage.expectRequests[0].condition).toMatchObject({ type: "telegram.message", count: 5 });
  const events = f.store.getRun(result.runId)!.events;
  expect(events.filter((event) => event.kind === "action")).toHaveLength(5);
  expect(events.filter((event) => event.kind === "step_started")).toHaveLength(7);
  expect(events.some((event) => event.kind === "record_started")).toBe(true);
});

it("does not let caught expectation failures turn into passing runs", async () => {
  const f = fixture(false);
  const flow = parseFlow({
    key: "fail",
    name: "Fail",
    story: "A failed expectation",
    actors: { alice: {} },
    views: {},
    async run(ctx: Parameters<NonNullable<ReturnType<typeof parseFlow>["run"]>>[0]) {
      try {
        await ctx.expect.http.status({ url: "http://example.test", equals: 200 });
      } catch {
        /* User code catches failure. */
      }
    },
  });
  expect((await runFlow(compile(flow), f.deps)).verdict).toBe("failed");
});

it("runs actors concurrently, serializes each actor and arms every together step before dispatch", async () => {
  const f = fixture();
  const started: string[] = [];
  const original = f.stage.executeTools.bind(f.stage);
  f.stage.executeTools = async (request, signal) => {
    started.push(...request.calls.map(({ actor }) => actor));
    if (request.calls.length === 2) {
      expect(f.stage.currentSteps.get("alice")).toBe("step-4");
      expect(f.stage.currentSteps.get("bob")).toBe("step-5");
    }
    return original(request, signal);
  };
  const flow = defineFlow({
    key: "parallel",
    name: "Parallel",
    story: "Two visitors read pages together",
    actors: { alice: { views: ["web"] }, bob: { views: ["web"] } },
    views: { web: { surface: "web" } },
    async run({ alice, bob, together }) {
      await Promise.all([
        alice.tool("view_text", {}),
        bob.tool("view_text", {}),
        alice.tool("view_text", {}),
      ]);
      await together([
        { actor: "alice", tool: "view_text", args: {} },
        { actor: "bob", tool: "view_text", args: {} },
      ]);
    },
  });
  const result = await runFlow(compile(parseFlow(flow)), f.deps);
  expect(result.verdict).toBe("passed");
  expect(started).toEqual(["alice", "bob", "alice", "alice", "bob"]);
  expect(f.stage.toolRequests.map(({ args }) => args.view)).toEqual([
    "alice.web",
    "bob.web",
    "alice.web",
    "alice.web",
    "bob.web",
  ]);
});

it("honors the action budget before dispatch and still cleans up", async () => {
  const f = fixture();
  const flow = defineFlow({
    key: "budget",
    name: "Budget",
    story: "Stop the burst at the configured action limit",
    budget: { actions: 1 },
    actors: { alice: {} },
    views: {},
    async run({ alice }) {
      await alice.tool("view_list", {});
      await alice.tool("view_list", {});
    },
  });
  const result = await runFlow(compile(parseFlow(flow)), f.deps);
  expect(result.verdict).not.toBe("passed");
  expect(f.stage.toolRequests).toHaveLength(1);
  expect(f.stage.flushRequests).toHaveLength(1);
});

it("returns a failed ToolResult while recording failure and stopping queued calls", async () => {
  const f = fixture();
  const dispatch = vi.fn<typeof f.stage.executeTools>(async ({ calls }) => {
    for (const { actor, tool, args } of calls)
      f.stage.append({
        kind: "action",
        by: "program",
        actor,
        step: f.stage.currentSteps.get(actor),
        tool,
        args,
        ok: false,
        error: "Denied",
        ms: 0,
      });
    return { results: [{ ok: false, error: { code: "denied", message: "Denied" }, ms: 0 }] };
  });
  f.stage.executeTools = dispatch;
  let observed: unknown;
  let queueRejected = false;
  const flow = defineFlow({
    key: "tool-failure",
    name: "Failure",
    story: "Tool failures stay visible in the verdict",
    actors: { alice: {} },
    views: {},
    async run({ alice }) {
      const failed = alice.tool("missing_tool", {});
      const queued = alice.tool("view_list", {});
      observed = await failed;
      try {
        await queued;
      } catch {
        queueRejected = true;
      }
    },
  });
  const result = await runFlow(compile(parseFlow(flow)), f.deps);
  expect(result.verdict).toBe("error");
  expect(observed).toMatchObject({ ok: false, error: { code: "denied" } });
  expect(queueRejected).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(
    f.store
      .getRun(result.runId)!
      .events.some((event) => event.kind === "step_finished" && event.status === "failed")
  ).toBe(true);
});

it("cancels a pending program tool and completes cleanup", async () => {
  const f = fixture();
  const cancel = new AbortController();
  let aborted = false;
  f.stage.executeTools = async (_request, signal) =>
    new Promise((_resolve, reject) => {
      signal!.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(signal!.reason);
        },
        { once: true }
      );
      cancel.abort();
    });
  const flow = defineFlow({
    key: "cancel",
    name: "Cancel",
    story: "Cancellation stops pending tools",
    actors: { alice: {} },
    views: {},
    async run({ alice }) {
      await alice.tool("view_list", {});
    },
  });
  const result = await runFlow(compile(parseFlow(flow)), f.deps, cancel.signal);
  expect(result.verdict).toBe("canceled");
  expect(aborted).toBe(true);
  expect(f.stage.flushRequests).toHaveLength(1);
});

it("does not fire together when one actor cannot arm its step", async () => {
  const f = fixture();
  const original = f.stage.setStep.bind(f.stage);
  f.stage.setStep = async (request, signal) => {
    if (request.actor === "bob") throw new Error("Cannot arm actor");
    return original(request, signal);
  };
  const flow = defineFlow({
    key: "arm-failure",
    name: "Arm failure",
    story: "All actors must be ready",
    actors: { alice: {}, bob: {} },
    views: {},
    async run({ together }) {
      await together([
        { actor: "alice", tool: "view_list", args: {} },
        { actor: "bob", tool: "view_list", args: {} },
      ]);
    },
  });
  expect((await runFlow(compile(parseFlow(flow)), f.deps)).verdict).toBe("error");
  expect(f.stage.toolRequests).toHaveLength(0);
  expect(f.stage.flushRequests).toHaveLength(1);
});

it("rejects program flows on prod: safe before provisioning", () => {
  const flow = defineFlow({
    key: "safe",
    name: "Safe",
    story: "Unrestricted host code needs review",
    prod: "safe",
    actors: { alice: {} },
    views: {},
    async run() {},
  });
  expect(() => compile(parseFlow(flow))).toThrow("prod: safe cannot execute program flows");
});

it("only fails the actor whose together tool failed", async () => {
  const f = fixture();
  f.stage.executeTools = async ({ calls }) => ({
    results: calls.map(({ actor, tool, args }) => {
      const ok = actor === "alice";
      f.stage.append({
        kind: "action",
        by: "program",
        actor,
        step: f.stage.currentSteps.get(actor),
        tool,
        args,
        ok,
        ms: 0,
        ...(ok ? {} : { error: "Denied" }),
      });
      return ok
        ? { ok: true, data: {}, ms: 0 }
        : { ok: false, error: { code: "forbidden", message: "Denied" }, ms: 0 };
    }),
  });
  const flow = defineFlow({
    key: "partial-failure",
    name: "Partial failure",
    story: "Each actor keeps its own tool outcome",
    actors: { alice: {}, bob: {} },
    views: {},
    async run({ together }) {
      await expect(
        together([
          { actor: "alice", tool: "view_list", args: {} },
          { actor: "bob", tool: "view_list", args: {} },
        ])
      ).rejects.toThrow();
    },
  });
  const result = await runFlow(compile(parseFlow(flow)), f.deps);
  expect(result.verdict).toBe("error");
  const steps = f.store
    .getRun(result.runId)!
    .events.filter((event) => event.kind === "step_finished");
  expect(steps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ actor: "alice", status: "passed" }),
      expect.objectContaining({
        actor: "bob",
        status: "failed",
        reason: expect.stringContaining("forbidden"),
      }),
    ])
  );
  expect(steps).toHaveLength(2);
});

it("reuses compiled dynamic step templates and resolves current variables without mutating args", async () => {
  const f = fixture();
  const flow = defineFlow({
    key: "cached",
    name: "Cached",
    story: "Repeated tools reuse a compiled actor step",
    actors: { alice: {} },
    views: {},
    async run({ alice }) {
      const args = { text: "{{run.marker}}" };
      for (let i = 0; i < 5; i++) await alice.tool("view_list", args);
      expect(args).toEqual({ text: "{{run.marker}}" });
    },
  });
  const plan = compile(parseFlow(flow));
  const compiling = vi.spyOn(compiler, "compile");
  try {
    const result = await runFlow(plan, f.deps);
    expect(result.verdict).toBe("passed");
    expect(compiling).toHaveBeenCalledTimes(1);
    expect(f.stage.toolRequests).toHaveLength(5);
    expect(f.stage.toolRequests.every(({ args }) => args.text !== "{{run.marker}}")).toBe(true);
    const events = f.store.getRun(result.runId)!.events;
    expect(
      events.filter((event) => event.kind === "step_started").map((event) => event.step)
    ).toEqual(["step-1", "step-2", "step-3", "step-4", "step-5"]);
    expect(
      events.filter((event) => event.kind === "action").every((event) => event.by === "program")
    ).toBe(true);
  } finally {
    compiling.mockRestore();
  }
});

it("observes unawaited queued failures without dispatching more tools", async () => {
  const f = fixture();
  f.stage.executeTools = async () => {
    throw new Error("Stage unavailable");
  };
  const flow = defineFlow({
    key: "unawaited",
    name: "Unawaited",
    story: "Every queued operation contributes to the verdict",
    actors: { alice: {} },
    views: {},
    async run({ alice }) {
      void alice.tool("view_list", {});
      void alice.tool("view_list", {});
    },
  });
  const result = await runFlow(compile(parseFlow(flow)), f.deps);
  expect(result.verdict).toBe("error");
  expect(
    f.store.getRun(result.runId)!.events.filter((event) => event.kind === "step_started")
  ).toHaveLength(1);
  expect(f.stage.flushRequests).toHaveLength(1);
});

describe("program step context", () => {
  const base = {
    key: "program.context",
    name: "Program context",
    story: "Program steps compile with the plan they belong to",
    actors: { alice: { views: ["web"] } },
    views: { web: { surface: "web" } },
  } satisfies Partial<FlowInput>;
  const check = { "web.visible": { text: "Ready" } };
  const suite = (text: string) => ({ acceptance: [{ id: "ready", text }] });
  const variants: [string, Partial<FlowInput>, unknown][] = [
    ["defaults", {}, {}],
    ["a version bump", { version: 2 }, {}],
    ["flow-level invariants", { expect_always: [{ "web.visible": { text: "Header" } }] }, {}],
    ["covered acceptance criteria", { covers: ["ready"] }, suite("Ready is visible.")],
    ["traceability", { traceability: { caseId: "CASE-1" } }, {}],
  ];

  async function programStepHashes(flow: Partial<FlowInput>, suite: unknown) {
    const f = fixture(true, 4);
    const keys: ReplayCacheKey[] = [];
    f.deps.replayCache = {
      append: vi.fn(),
      latest: vi.fn(async () => undefined),
      history: vi.fn(async () => []),
      pending: vi.fn(async (key?: ReplayCacheKey) => {
        keys.push(key!);
        return [];
      }),
    } satisfies ReplayCache;
    const plan = compile(
      parseFlow(
        {
          ...base,
          ...flow,
          async run({ expect }: ProgramContext) {
            await expect.web.visible(check["web.visible"]);
          },
        },
        {},
        suite
      )
    );
    expect((await runFlow(plan, f.deps)).verdict).toBe("passed");
    return keys.map((key) => key.stepHash);
  }

  it.each(variants)(
    "hashes a program step like the equivalent YAML step under %s",
    async (_, flow, suite) => {
      const yaml = compile(
        parseFlow({ ...base, ...flow, steps: [{ actor: "alice", expect: [check] }] }, {}, suite)
      );
      expect(await programStepHashes(flow, suite)).toEqual([yaml.lanes[0]!.steps[0]!.stepHash]);
    }
  );

  it("changes program step replay keys when the flow version changes", async () => {
    const [v1] = await programStepHashes({ version: 1 }, {});
    const [v2] = await programStepHashes({ version: 2 }, {});
    expect(v1).toBeDefined();
    expect(v2).not.toBe(v1);
  });

  it("compiles program steps on custom provider surfaces with the run's registry", async () => {
    const providers = new ProviderRegistry().register({
      apiVersion: 1,
      id: "kiosk-provider",
      version: "1.0.0",
      surfaces: [{ id: "kiosk", placements: ["local-host"] }],
      stage: () => [],
    });
    const f = fixture();
    const flow = {
      ...base,
      views: { web: { surface: "kiosk" } },
      async run({ alice }: ProgramContext) {
        await alice.do("Check in at the kiosk");
        await alice.tool("view_list", {});
      },
    };
    const plan = compile(parseFlow(flow, {}, {}, providers), undefined, { providers });
    const result = await runFlow(plan, { ...f.deps, providers });
    expect(result.verdict).toBe("passed");
    expect(f.stage.openRequests).toMatchObject([{ type: "provider", surface: "kiosk" }]);
    expect(f.runtime.sessions[0]!.instructions[0]).toContain("Check in at the kiosk");
    expect(f.stage.toolRequests).toHaveLength(1);
  });
});
