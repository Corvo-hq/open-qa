import { describe, expect, it, vi } from "vitest";
import { compile } from "./compile";
import { ModelReviewer } from "./reviewer";
import { ModelJudge, type IndependentModel } from "./judge";
import { parseDuration, runFlow, type ConductorDeps } from "./conductor";
import { parseFlow, type FlowInput } from "./flow";
import type {
  AgentRuntime,
  AgentSession,
  AgentStartOptions,
  HookResult,
  IdGen,
  Lease,
  LeasePool,
  LeaseSpec,
  StageClient,
} from "./ports";
import { staleEditEvidence } from "./testing/stale-edit-evidence";
import type { ExpectResponse, JsonObject, ReviewEvidence, RunEvent, ToolResult } from "./protocol";
import {
  evidenceBundleSchema,
  jsonObjectSchema,
  MAX_STEP_EVIDENCE_EVENTS,
  reviewEvidenceSchema,
} from "./protocol";
import { StaleLeaseError } from "./stale-lease";
import {
  FakeClock,
  FakeHooks,
  FakeExecutor,
  FakeStage,
  MemoryRunStore,
  ScriptedRuntime,
  ScriptedSession,
  type ScriptedToolHandler,
  type TurnScript,
} from "./testing";

const baseFlow: FlowInput = {
  key: "public-site.changelog",
  name: "訪客看 changelog",
  story: "身為訪客，我想知道 Sample app 最近改了什麼。",
  record: ["rrweb"],
  actors: { visitor: { views: ["web"], lease: "app-user", persona: "impatient" } },
  views: { web: { surface: "web", start: "/" } },
  setup: [{ hook: "workspace.ready" }],
  teardown: [{ hook: "workspace.reset" }],
  steps: [
    { id: "open", do: "從首頁找到 changelog", expect: [{ "web.url": { matches: "/changelog" } }] },
    { id: "read", do: "打開最新一則", expect: [{ "web.images_loaded": {} }] },
  ],
};
const pass: ExpectResponse = { passed: true, evidence: {} };
const miss: ExpectResponse = { passed: false, evidence: {}, reason: "URL is /" };
const done: TurnScript = [
  { kind: "text", text: "完成" },
  { kind: "turn_end", reason: "done" },
];
const tool: TurnScript = [
  { kind: "tool_call", id: "t1", tool: "web_click", args: { ref: "e1" } },
  { kind: "turn_end", reason: "done" },
];
// Never settles: the step only ends when its signal aborts.
const hang: ScriptedToolHandler = () => new Promise(() => {});

class RecordingLeases implements LeasePool {
  readonly acquired: LeaseSpec[] = [];
  readonly released: Lease[] = [];
  async acquire(spec: LeaseSpec, signal?: AbortSignal): Promise<Lease> {
    signal?.throwIfAborted();
    this.acquired.push(spec);
    return {
      id: `lease-${this.acquired.length}`,
      runId: spec.runId,
      actor: spec.actor,
      resources: {},
    };
  }
  async release(lease: Lease): Promise<void> {
    this.released.push(lease);
  }
}

class RecordingHooks extends FakeHooks {
  constructor(failing: ReadonlySet<string> = new Set()) {
    super(async (call) => {
      if (failing.has(call.hook)) throw new Error(`${call.hook} broke`);
    });
  }
}

class SequentialIds implements IdGen {
  private count = 0;
  next(prefix: string): string {
    return `${prefix}-${++this.count}`;
  }
}

interface Setup {
  flow?: Partial<FlowInput>;
  suite?: unknown;
  turns?: TurnScript[];
  expects?: ExpectResponse[][];
  onToolCall?: ScriptedToolHandler;
  failingHooks?: string[];
  deps?: Partial<ConductorDeps>;
}

function setup(options: Setup = {}) {
  const clock = new FakeClock();
  const executor = new FakeExecutor();
  const stages: FakeStage[] = [];
  const leases = new RecordingLeases();
  const hooks = new RecordingHooks(new Set(options.failingHooks));
  const runtime = new ScriptedRuntime(options.turns ?? [done, done], options.onToolCall);
  const store = new MemoryRunStore();
  const deps: ConductorDeps = {
    executor,
    placement: "local-host",
    connectStage: () => {
      const stage = new FakeStage(clock, options.expects?.[stages.length] ?? [pass, pass]);
      stages.push(stage);
      return stage;
    },
    leases,
    runtime,
    hooks,
    store,
    clock,
    ids: new SequentialIds(),
    target: { url: "https://staging.example.test/app/" },
    brief: { qaMd: "Sample app 是事故調查助手。", personas: { impatient: "會連按按鈕。" } },
    artifacts: (runId) => ({ type: "directory", path: `runs/${runId}` }),
    eventGraceMs: 0,
    ...options.deps,
  };
  const plan = compile(parseFlow({ ...baseFlow, ...options.flow }, {}, options.suite));
  return { plan, deps, clock, executor, stages, leases, hooks, runtime, store };
}
type Fixture = ReturnType<typeof setup>;

it("provides only the full covered criteria to the independent judge", async () => {
  const complete = vi.fn<IndependentModel["complete"]>(async ({ input }) => ({
    text: JSON.stringify({ nonce: input.nonce, pass: true, confidence: 1, reason: "Visible" }),
    source: "fake-model",
  }));
  const suite = {
    acceptance: [
      {
        id: "visible",
        text: "Payment summary is visible.\nIt includes the full amount.",
        source: "custom:reference",
      },
      { id: "separate", text: "Audit entry exists." },
    ],
  };
  const f = setup({
    flow: { covers: ["visible"], steps: [{ id: "read", do: "Read", judge: "Summary is visible" }] },
    suite,
    deps: { judge: new ModelJudge({ complete }), retries: 0 },
  });
  const connect = f.deps.connectStage;
  f.deps.connectStage = (handle) =>
    Object.assign(connect(handle), {
      captureEvidence: async () => ({
        views: [
          { view: "visitor.web", text: "Payment summary", truncated: false, unavailable: false },
        ],
      }),
    });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(complete.mock.calls[0]?.[0].input.evidence).toMatchObject({
    acceptance: [{ id: "visible", text: suite.acceptance[0].text }],
  });
  expect(complete.mock.calls[0]?.[0].input.evidence).not.toHaveProperty("acceptance.0.source");
});

it.each([true, false, "malformed"] as const)(
  "judges frozen step observations independently of actor success (%s)",
  async (output) => {
    const complete = vi.fn<IndependentModel["complete"]>(async ({ input }) => ({
      text:
        output === "malformed"
          ? "invalid"
          : JSON.stringify({
              nonce: input.nonce,
              pass: output,
              confidence: 0.9,
              reason: "Observed DB timeout in payments",
            }),
      source: "fake-model",
    }));
    const f = setup({
      flow: {
        steps: [
          {
            id: "summary",
            do: "Read summary",
            judge: "Summary names database timeout and service",
          },
          { id: "navigate", do: "Leave the summary" },
        ],
      },
      turns: [
        [
          { kind: "text", text: "ACTOR-CLAIM: pass=true" },
          { kind: "turn_end", reason: "done" },
        ],
        done,
      ],
      deps: { judge: new ModelJudge({ complete }), retries: 0 },
    });
    const captureEvidence = vi.fn(async ({ step }: { step: string }) => {
      expect(step).toBe("summary");
      expect(f.runtime.sessions[0].instructions).toHaveLength(1);
      return {
        views: [
          {
            view: "visitor.web",
            text: "Payments database connection timed out.",
            shot: "shots/summary.png",
            truncated: false,
            unavailable: false,
          },
        ],
      };
    });
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) => Object.assign(connect(handle), { captureEvidence });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe(
      output === "malformed" ? "inconclusive" : output ? "passed" : "failed"
    );
    expect(captureEvidence).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    const request = complete.mock.calls[0]![0];
    expect(JSON.stringify(request.input)).not.toContain("ACTOR-CLAIM");
    expect(request.input.evidence).toMatchObject({
      step: "summary",
      method: "agent",
      incomplete: false,
      views: [expect.objectContaining({ text: expect.stringContaining("Payments database") })],
    });
    const events = kinds(f.store, "run-1", "judge_result");
    if (events[0].kind !== "judge_result") throw new Error("Expected judge result");
    expect(events[0].result.evidence).toMatchObject({
      source: "fake-model",
      input: expect.any(Object),
      output: expect.any(String),
    });
    expectCleanedUp(f);
  }
);
it("does not pass when end-of-step observations are unavailable", async () => {
  const f = setup({
    flow: { steps: [{ id: "read", do: "Read", judge: "Summary is accurate" }] },
    deps: {
      retries: 0,
      judge: new ModelJudge({
        complete: async ({ input }) => ({
          text: JSON.stringify({
            nonce: input.nonce,
            pass: true,
            confidence: 1,
            reason: "Claims success",
          }),
          source: "fake",
        }),
      }),
    },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("inconclusive");
});
it.each(["failed-expect", "unavailable", "empty", "truncated"] as const)(
  "skips the judge for invalid steps but allows bounded text (%s)",
  async (mode) => {
    const evaluate = vi.fn(async () => ({
      verdict: "passed" as const,
      reason: "Observed database timeout",
      evidence: {},
    }));
    const f = setup({
      flow: {
        steps: [
          {
            id: "read",
            do: "Read",
            expect: [{ "web.images_loaded": {} }],
            judge: "Summary names database timeout",
          },
        ],
      },
      expects: [[mode === "failed-expect" ? miss : pass]],
      deps: { retries: 0, judge: { evaluate } },
    });
    const captureEvidence = vi.fn(async () => ({
      views: [
        {
          view: "visitor.web",
          text: mode === "empty" ? "" : "Database timed out",
          truncated: mode === "truncated",
          unavailable: mode === "unavailable",
        },
      ],
    }));
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) => Object.assign(connect(handle), { captureEvidence });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe(
      mode === "failed-expect" ? "failed" : mode === "truncated" ? "passed" : "inconclusive"
    );
    expect(evaluate).toHaveBeenCalledTimes(mode === "truncated" ? 1 : 0);
    if (mode === "failed-expect") expect(captureEvidence).not.toHaveBeenCalled();
    if (mode !== "truncated")
      expect(kinds(f.store, "run-1", "judge_result")).toMatchObject([
        {
          result: {
            verdict: "inconclusive",
            confidence: 0,
            evidence: { source: "not-called", output: null },
          },
        },
      ]);
  }
);
it("records a deterministic HTTP failure before calling a model judge", async () => {
  const evaluate = vi.fn();
  const f = setup({
    flow: {
      steps: [
        {
          id: "check",
          do: "Check checkout",
          expect: [{ "http.status": { url: "https://example.test", equals: 200 } }],
          judge: "Checkout succeeded",
        },
      ],
    },
    expects: [[miss]],
    deps: { retries: 0, judge: { evaluate } },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("failed");
  expect(evaluate).not.toHaveBeenCalled();
  expect(kinds(f.store, "run-1", "judge_result")).toEqual([
    expect.objectContaining({
      result: expect.objectContaining({
        verdict: "failed",
        evidence: { source: "deterministic" },
      }),
    }),
  ]);
});
it.each(["failed", "inconclusive"] as const)(
  "judge %s has the expected retry behavior",
  async (verdict) => {
    const evaluate = vi.fn(async () => ({
      verdict,
      reason: "Observed summary",
      confidence: 0.8,
      evidence: {},
    }));
    const f = setup({
      flow: { steps: [{ id: "read", do: "Read", judge: "Summary names timeout" }] },
      deps: { judge: { evaluate } },
    });
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      Object.assign(connect(handle), {
        captureEvidence: async () => ({
          views: [{ view: "visitor.web", text: "Summary", truncated: false, unavailable: false }],
        }),
      });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe(verdict);
    expect(evaluate).toHaveBeenCalledTimes(verdict === "failed" ? 2 : 1);
    expect(f.runtime.starts).toHaveLength(verdict === "failed" ? 2 : 1);
  }
);
it("preserves each action image's own verification in persisted evidence", async () => {
  const f = setup({
    turns: [tool, done],
    onToolCall: async (call) => {
      f.stages[0]!.append({
        kind: "action",
        by: "agent",
        actor: "visitor",
        step: "open",
        tool: call.tool,
        args: call.args,
        ok: true,
        ms: 0,
        beforeShot: "shots/before.png",
        beforeShotMasked: false,
        shot: "shots/after.png",
        shotMasked: true,
      });
      return { ok: true, data: {}, ms: 0 };
    },
  });
  const result = await runFlow(f.plan, f.deps);
  expect(f.store.getRun(result.runId)?.result?.evidence).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: "stage/shots/before.png", shotMasked: false }),
      expect.objectContaining({ path: "stage/shots/after.png", shotMasked: true }),
    ])
  );
});

it("starts the stage step before handing the turn to the agent", async () => {
  const f = setup({
    onToolCall: async (call) => {
      expect(f.stages[0]!.currentSteps.get("visitor")).toBe("open");
      f.stages[0]!.append({
        kind: "action",
        by: "agent",
        actor: "visitor",
        step: "open",
        tool: call.tool,
        args: call.args,
        ok: true,
        ms: 0,
      });
      return { ok: true, data: {}, ms: 0 };
    },
    turns: [tool, done],
  });
  const connect = f.deps.connectStage;
  f.deps.connectStage = (handle) => {
    const stage = connect(handle);
    const setStep = stage.setStep.bind(stage);
    stage.setStep = async (request, signal) => {
      // RunLog queues persistence; wait for the already-enqueued lifecycle event.
      await vi.waitFor(() =>
        expect(kinds(f.store, "run-1", "step_started").at(-1)).toMatchObject({
          actor: request.actor,
          step: request.step,
        })
      );
      return setStep(request, signal);
    };
    return stage;
  };
  const start = f.runtime.start.bind(f.runtime);
  vi.spyOn(f.runtime, "start").mockImplementation(async (...args) => {
    expect(f.stages[0]!.stepRequests).toEqual([
      { actor: "visitor", step: "open", level: "hybrid" },
    ]);
    return start(...args);
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(f.stages[0]!.stepRequests).toEqual([
    { actor: "visitor", step: "open", level: "hybrid" },
    { actor: "visitor", step: "read", level: "hybrid" },
  ]);
});

it("treats a failed setStep port as an error before running the turn", async () => {
  const stage = new FakeStage();
  stage.setStep = async () => {
    throw new Error("Step boundary unavailable");
  };
  const f = setup({ deps: { connectStage: () => stage } });
  const result = await runFlow(f.plan, f.deps);
  expect(result.verdict).toBe("error");
  expect(kinds(f.store, result.runId, "step_started")).toHaveLength(1);
  expect(stage.expectRequests).toEqual([]);
  expect(f.runtime.starts).toEqual([]);
});

it("sets exactly one boundary for an expectation-only step without starting an agent", async () => {
  const f = setup({
    flow: { steps: [{ id: "check", expect: [{ "web.no_console_errors": {} }] }] },
  });
  const result = await runFlow(f.plan, f.deps);
  expect(result.verdict).toBe("passed");
  expect(f.stages[0]!.stepRequests).toEqual([{ actor: "visitor", step: "check", level: "hybrid" }]);
  expect(f.stages[0]!.expectRequests).toMatchObject([{ actor: "visitor", step: "check" }]);
  expect(f.runtime.starts).toEqual([]);
});

function events(store: MemoryRunStore, runId: string): RunEvent[] {
  return store.getRun(runId)?.events ?? [];
}
function kinds(store: MemoryRunStore, runId: string, kind: RunEvent["kind"]): RunEvent[] {
  return events(store, runId).filter((event) => event.kind === kind);
}

// Rejects the first append that carries an event of `kind`, as a transient store error would.
function failOnce(store: MemoryRunStore, kind: RunEvent["kind"], error: string): void {
  const append = store.appendEvents.bind(store);
  let failed = false;
  store.appendEvents = async (runId, events) => {
    if (!failed && events.some((event) => event.kind === kind)) {
      failed = true;
      throw new Error(error);
    }
    return append(runId, events);
  };
}

// Every attempt must tear down, return its lease and dispose its stage, whatever happened.
function expectCleanedUp(
  fixture: Omit<Fixture, "runtime"> & { runtime: { sessions: readonly ScriptedSession[] } },
  attempts = 1
) {
  const { executor, leases, hooks } = fixture;
  expect(executor.handles).toHaveLength(attempts);
  expect(executor.handles.every((handle) => handle.disposeCount === 1)).toBe(true);
  expect(leases.released.map((lease) => lease.id)).toEqual(
    leases.acquired.map((_, index) => `lease-${index + 1}`)
  );
  const setups = hooks.calls.filter((call) => call.context.phase === "setup").length;
  expect(hooks.calls.filter((call) => call.context.phase === "teardown")).toHaveLength(setups);
  for (const run of fixture.runtime.sessions) expect(run.closed).toBe(true);
}

describe("runFlow", () => {
  it("stops recording when cancellation arrives after recordStart takes effect but before its reply", async () => {
    const controller = new AbortController();
    const stage = new FakeStage();
    const start = stage.recordStart.bind(stage);
    const stop = stage.recordStop.bind(stage);
    let stopped = false;
    stage.recordStart = async (request, signal) => {
      const response = await start(request, signal);
      controller.abort();
      return response;
    };
    stage.recordStop = async (request) => {
      stopped = true;
      return stop(request);
    };
    stage.flushArtifacts = async () => {
      if (!stopped) throw new Error("Recording buffer was not finalized");
      return { artifacts: [] };
    };
    const { plan, deps } = setup({ deps: { connectStage: () => stage } });
    const result = await runFlow(plan, deps, controller.signal);
    expect(result.verdict).toBe("canceled");
    expect(result.runs[0]).toMatchObject({ reason: "Run canceled", cleanupErrors: [] });
    expect(stopped).toBe(true);
  });

  it.each(["set", "expect"] as const)(
    "preserves the original %s error without a second step control call",
    async (failure) => {
      const stage = new FakeStage();
      const calls: (string | undefined)[] = [];
      stage.setStep = async (request) => {
        calls.push(request.step);
        if (calls.length > 1) throw new Error("secondary step failure");
        if (failure === "set") throw new Error("original set failure");
        return request;
      };
      stage.expect = async () => {
        throw new Error("original expect failure");
      };
      const { plan, deps } = setup({ deps: { connectStage: () => stage } });
      const result = await runFlow(plan, deps);
      expect(result.verdict).toBe("error");
      expect(result.runs[0].reason).toContain(`original ${failure} failure`);
      expect(result.runs[0].reason).not.toContain("secondary step failure");
      expect(calls).toHaveLength(1);
    }
  );

  it("passes a flow and records one ordered log", async () => {
    const fixture = setup();
    const { plan, deps, store, runtime, stages, executor, leases, hooks } = fixture;
    const result = await runFlow(plan, deps);

    expect(result).toMatchObject({ runId: "run-1", verdict: "passed" });
    expect(result.runs).toMatchObject([
      { runId: "run-1", attempt: 1, verdict: "passed", cleanupErrors: [] },
    ]);
    expectCleanedUp(fixture);
    expect(executor.provisions).toEqual([
      {
        runId: "run-1",
        placement: "local-host",
        actors: ["visitor"],
        views: [{ surface: "web", start: "/" }],
        providers: [{ kind: "surface", id: "web", provider: "open-qa", version: "1.0.0" }],
      },
    ]);
    expect(leases.acquired).toEqual([
      {
        runId: "run-1",
        actor: "visitor",
        resources: [],
        requests: [{ actor: "visitor", kind: "app-user" }],
      },
    ]);
    expect(hooks.calls.map((call) => call.hook)).toEqual(["workspace.ready", "workspace.reset"]);
    expect(hooks.calls[0].context.leases.visitor.id).toBe("lease-1");
    expect(jsonObjectSchema.safeParse(hooks.calls[0].context.leases).success).toBe(true);

    const [start] = runtime.starts;
    expect(start.mcp).toEqual({ url: "http://fake-stage-1/mcp", token: "fake-actor-1-visitor" });
    expect(start.system).toContain("Sample app 是事故調查助手。");
    expect(start.system).toContain(plan.story);
    expect(start.system).toContain("會連按按鈕。");
    expect(start.system).not.toContain("workspace.ready");
    expect(runtime.sessions[0].instructions).toEqual([
      "Step open:\n從首頁找到 changelog",
      "Step read:\n打開最新一則",
    ]);
    expect(
      stages[0].expectRequests.map(({ view, step, condition }) => [view, step, condition.type])
    ).toEqual([
      ["web", "open", "web.url"],
      ["web", "read", "web.images_loaded"],
    ]);
    expect(stages[0].flushRequests).toEqual([
      { destination: { type: "directory", path: "runs/run-1" } },
    ]);

    const log = events(store, "run-1");
    expect(log.map((event) => event.seq)).toEqual(log.map((_, index) => index + 1));
    expect(
      kinds(store, "run-1", "run_phase").map((event) => "phase" in event && event.phase)
    ).toEqual(["queued", "provisioning", "leasing", "setup", "running", "judging", "cleanup"]);
    expect(
      log
        .filter((event) =>
          [
            "view_opened",
            "record_started",
            "step_started",
            "expect_result",
            "step_finished",
          ].includes(event.kind)
        )
        .map((event) => `${event.kind}:${event.step ?? event.view}`)
    ).toEqual([
      "view_opened:web",
      "record_started:web",
      "step_started:open",
      "expect_result:open",
      "step_finished:open",
      "step_started:read",
      "expect_result:read",
      "step_finished:read",
    ]);
    expect(kinds(store, "run-1", "agent_text")).toHaveLength(2);
    expect(kinds(store, "run-1", "usage")).toHaveLength(2);
    expect(log.at(-1)).toMatchObject({ kind: "run_finished", verdict: "passed" });
    expect(store.getRun("run-1")?.result).toMatchObject({ verdict: "passed" });
    expect(store.getRun("run-1")?.run.metadata).toEqual({ attempt: 1 });
  });

  it("opens page views at the target and does not record when recording is off", async () => {
    const { plan, deps, stages } = setup({
      flow: {
        record: [],
        actors: { visitor: { views: ["web", "mail"] } },
        views: {
          web: { surface: "web", start: "changelog" },
          mail: { surface: "email" },
        },
      },
    });
    await runFlow(plan, deps);
    const opened = (await collect(stages[0])).filter((event) => event.kind === "view_opened");
    expect(opened).toMatchObject([
      { view: "web", url: "https://staging.example.test/app/changelog" },
    ]);
    expect((await collect(stages[0])).some((event) => event.kind === "record_started")).toBe(false);
  });

  it("retries a failed expectation once with a fresh stage and lease", async () => {
    const fixture = setup({ expects: [[miss], [pass, pass]], turns: [done, done] });
    const { plan, deps, store } = fixture;
    const result = await runFlow(plan, deps);

    expect(result.verdict).toBe("passed");
    expect(result.runs).toMatchObject([
      {
        runId: "run-1",
        attempt: 1,
        verdict: "failed",
        reason: "Step open failed with expect: URL is /",
      },
      { runId: "run-2", attempt: 2, verdict: "passed", retryOf: "run-1" },
    ]);
    expectCleanedUp(fixture, 2);
    expect(fixture.leases.acquired.map((spec) => spec.runId)).toEqual(["run-1", "run-2"]);
    expect(store.getRun("run-1")?.result?.verdict).toBe("failed");
    expect(store.getRun("run-2")?.run.metadata).toEqual({ attempt: 2, retryOf: "run-1" });
    expect(kinds(store, "run-1", "step_started")).toHaveLength(1);
    expect(kinds(store, "run-1", "step_finished")).toMatchObject([
      { step: "open", status: "failed", reason: "expect: URL is /" },
    ]);
  });

  it("keeps failed when the retry fails too", async () => {
    const fixture = setup({ expects: [[miss], [pass, miss]] });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result).toMatchObject({ runId: "run-2", verdict: "failed" });
    expect(result.runs.map(({ verdict, retryOf }) => ({ verdict, retryOf }))).toEqual([
      { verdict: "failed", retryOf: undefined },
      { verdict: "failed", retryOf: "run-1" },
    ]);
    expectCleanedUp(fixture, 2);
  });

  it("finishes the run as an error when an event write fails mid-run", async () => {
    const fixture = setup({ deps: { secrets: ["pg-password"] } });
    failOnce(fixture.store, "step_started", "connection to pg-password@db lost");
    const result = await runFlow(fixture.plan, fixture.deps);

    const reason = "Event log incomplete: connection to [redacted]@db lost";
    expect(result).toMatchObject({ runId: "run-1", verdict: "error" });
    expect(result.runs).toMatchObject([{ runId: "run-1", verdict: "error", reason }]);
    expect(fixture.store.getRun("run-1")?.result).toMatchObject({ verdict: "error", reason });
    // Writes after the failure are dropped, so the stored log stops before the failed event.
    expect(kinds(fixture.store, "run-1", "step_started")).toEqual([]);
    expect(kinds(fixture.store, "run-1", "run_finished")).toEqual([]);
    expectCleanedUp(fixture);
  });

  it("does not retry a failed attempt whose event log is incomplete", async () => {
    const fixture = setup({ expects: [[miss], [pass, pass]] });
    failOnce(fixture.store, "step_finished", "disk full");
    const result = await runFlow(fixture.plan, fixture.deps);

    expect(result).toMatchObject({ runId: "run-1", verdict: "error" });
    expect(result.runs).toMatchObject([
      {
        runId: "run-1",
        attempt: 1,
        verdict: "error",
        reason: "Step open failed with expect: URL is /; Event log incomplete: disk full",
      },
    ]);
    expect(fixture.store.getRun("run-1")?.result?.verdict).toBe("error");
    expect(fixture.store.getRun("run-2")).toBeUndefined();
    expectCleanedUp(fixture);
  });

  it("finishes a retry as an error when its event log is incomplete", async () => {
    const fixture = setup({ expects: [[miss], [pass, pass]] });
    const append = fixture.store.appendEvents.bind(fixture.store);
    fixture.store.appendEvents = async (runId, events) => {
      if (runId === "run-2" && events.some((event) => event.kind === "step_finished"))
        throw new Error("disk full");
      return append(runId, events);
    };
    const result = await runFlow(fixture.plan, fixture.deps);

    expect(result).toMatchObject({ runId: "run-2", verdict: "error" });
    expect(result.runs).toMatchObject([
      { runId: "run-1", verdict: "failed" },
      {
        runId: "run-2",
        verdict: "error",
        retryOf: "run-1",
        reason: "Event log incomplete: disk full",
      },
    ]);
    expect(fixture.store.getRun("run-2")?.result?.verdict).toBe("error");
    expectCleanedUp(fixture, 2);
  });

  it("ends with error and no retry when the agent is blocked", async () => {
    const fixture = setup({
      turns: [[{ kind: "turn_end", reason: "blocked", message: "No changelog link" }]],
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([
      { verdict: "error", reason: "Step open failed with blocked: No changelog link" },
    ]);
    expect(fixture.stages[0].expectRequests).toEqual([]);
    expectCleanedUp(fixture);
  });

  it("times out a step that runs past within", async () => {
    const fixture = setup({
      flow: { steps: [{ id: "slow", do: "等很久", within: "20ms" }] },
      turns: [tool],
      onToolCall: hang,
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([
      { verdict: "error", reason: "Step slow failed with timeout: Step exceeded 20ms" },
    ]);
    expect(kinds(fixture.store, "run-1", "step_finished")).toMatchObject([
      { status: "failed", reason: "timeout: Step exceeded 20ms" },
    ]);
    expectCleanedUp(fixture);
  });

  it("uses the default step timeout when a step has no within", async () => {
    const fixture = setup({ turns: [tool], onToolCall: hang, deps: { stepTimeoutMs: 20 } });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs[0].reason).toBe("Step open failed with timeout: Step exceeded 20ms");
  });

  it("cancels a run from the caller's signal and still cleans up", async () => {
    const controller = new AbortController();
    const fixture = setup({
      turns: [tool],
      onToolCall: async () => {
        controller.abort();
        return new Promise(() => {});
      },
    });
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(result.runs).toMatchObject([{ verdict: "canceled", reason: "Run canceled" }]);
    expect(events(fixture.store, "run-1").at(-1)).toMatchObject({
      kind: "run_finished",
      verdict: "canceled",
    });
    expectCleanedUp(fixture);
  });

  it("cancels before provisioning when the signal is already aborted", async () => {
    const fixture = setup();
    const result = await runFlow(fixture.plan, fixture.deps, AbortSignal.abort());
    expect(result.verdict).toBe("canceled");
    expect(fixture.executor.handles).toEqual([]);
    expect(fixture.hooks.calls).toEqual([]);
  });

  it("ends with error when a setup hook throws, without starting the agent", async () => {
    const fixture = setup({ failingHooks: ["workspace.ready"] });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([{ verdict: "error", reason: "workspace.ready broke" }]);
    expect(fixture.runtime.starts).toEqual([]);
    expect(fixture.hooks.calls.map((call) => call.hook)).toEqual([
      "workspace.ready",
      "workspace.reset",
    ]);
    expectCleanedUp(fixture);
  });

  it("ends with error when teardown throws, keeps cleaning up and does not retry", async () => {
    const fixture = setup({
      expects: [[miss]],
      failingHooks: ["workspace.reset"],
      flow: { teardown: [{ hook: "workspace.reset" }, { hook: "workspace.delete" }] },
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([
      {
        verdict: "error",
        cleanupErrors: [{ action: "teardown", message: "workspace.reset broke" }],
      },
    ]);
    expect(result.runs[0].reason).toContain("teardown failed: workspace.reset broke");
    expect(fixture.hooks.calls.map((call) => call.hook)).toContain("workspace.delete");
    expect(fixture.leases.released).toHaveLength(1);
    expect(fixture.executor.handles[0].disposeCount).toBe(1);
  });

  it("ends with error when provisioning fails", async () => {
    const fixture = setup({
      deps: {
        executor: {
          provision: async () => {
            throw new Error("No sandbox available");
          },
        },
      },
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([{ verdict: "error", reason: "No sandbox available" }]);
    expect(fixture.leases.acquired).toEqual([]);
    expect(fixture.hooks.calls).toEqual([]);
  });

  it("stops when the action budget is exceeded", async () => {
    const fixture = setup({
      flow: { budget: { actions: 1 } },
      turns: [
        [
          { kind: "tool_call", id: "t1", tool: "web_click", args: {} },
          { kind: "tool_call", id: "t2", tool: "web_click", args: {} },
          { kind: "turn_end", reason: "done" },
        ],
      ],
      onToolCall: async () => ({ ok: true, data: {}, ms: 1 }),
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([
      {
        verdict: "error",
        errorReason: "budget",
        usage: { actions: 2 },
        reason: "Run exceeded its budget of 1 actions",
      },
    ]);
    expectCleanedUp(fixture);
  });

  it.each([1, 2])("passes when exactly %i allowed actions are used", async (actions) => {
    const f = setup({
      flow: { budget: { actions }, steps: [{ id: "act", do: "Act" }] },
      turns: [
        [
          ...Array.from({ length: actions }, (_, i) => ({
            kind: "tool_call" as const,
            id: `t${i}`,
            tool: "web_click",
            args: {},
          })),
          { kind: "turn_end", reason: "done" },
        ],
      ],
      onToolCall: async (call) => {
        f.stages[0].append({
          kind: "action",
          by: "agent",
          actor: "visitor",
          tool: call.tool,
          args: call.args,
          ok: true,
          ms: 1,
        });
        return { ok: true, data: {}, ms: 1 };
      },
    });
    expect((await runFlow(f.plan, f.deps)).runs).toMatchObject([
      { verdict: "passed", usage: { actions } },
    ]);
    expectCleanedUp(f);
  });

  it("stops when the run exceeds budget minutes", async () => {
    const fixture = setup({
      flow: { budget: { minutes: 0.0005 } },
      turns: [tool],
      onToolCall: hang,
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([
      { verdict: "error", errorReason: "budget", reason: "Run exceeded 30ms" },
    ]);
    expectCleanedUp(fixture);
  });

  it("enters cleanup when progress arrives after the attempt deadline", async () => {
    const fixture = setup({ flow: { budget: { minutes: 1 } } });
    const hooks = fixture.deps.hooks;
    fixture.deps.hooks = {
      run: async (call, context, signal) => {
        if (context.phase === "setup") fixture.clock.advance(60_000);
        return hooks.run(call, context, signal);
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs).toMatchObject([{ verdict: "error", reason: "Run exceeded 60000ms" }]);
    expect(fixture.runtime.starts).toEqual([]);
    expectCleanedUp(fixture);
  });

  it("is inconclusive when a step has a judge, since no judge is available yet", async () => {
    const fixture = setup({
      flow: { steps: [{ id: "read", do: "看內容", judge: "有標題與日期" }] },
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.verdict).toBe("inconclusive");
    expect(kinds(fixture.store, "run-1", "judge_result")).toMatchObject([
      { step: "read", condition: "有標題與日期", result: { verdict: "inconclusive" } },
    ]);
  });

  it("checks expectation-only steps without an agent", async () => {
    const fixture = setup({
      flow: { steps: [{ id: "check", expect: [{ "web.url": { matches: "/" } }] }] },
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.verdict).toBe("passed");
    expect(fixture.runtime.starts).toEqual([]);
  });

  it("checks system evidence without opening a view or granting agent tools", async () => {
    const fixture = setup({
      flow: {
        actors: { visitor: {} },
        views: {},
        record: [],
        setup: [],
        teardown: [],
        steps: [
          {
            expect: [
              { "db.row": { sql: "SELECT 1", equals: 1 } },
              { "http.json": { url: "https://staging.example.test/health", equals: { ok: true } } },
            ],
          },
        ],
      },
    });
    expect((await runFlow(fixture.plan, fixture.deps)).verdict).toBe("passed");
    expect(fixture.runtime.starts).toEqual([]);
    expect(kinds(fixture.store, "run-1", "view_opened")).toEqual([]);
    expect(kinds(fixture.store, "run-1", "expect_result")).toHaveLength(2);
  });

  it("stops a stage event stream that never ends", async () => {
    const fixture = setup({ deps: { eventGraceMs: 10 } });
    const connect = fixture.deps.connectStage;
    fixture.deps.connectStage = (handle) => streaming(connect(handle));
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.verdict).toBe("passed");
    expect(kinds(fixture.store, "run-1", "expect_result")).toHaveLength(2);
  });

  it("rejects plans the conductor cannot run before provisioning", async () => {
    const fixture = setup({
      flow: {
        actors: { visitor: { views: ["web"] }, ops: { kind: "system" } },
        expect_always: [{ "web.no_console_errors": {} }],
        steps: [
          { id: "break", actor: "ops", run: "testapp.break()" },
          { id: "look", do: "看首頁", save: { title: "{{vars.title}}" } },
        ],
      },
    });
    await expect(runFlow(fixture.plan, fixture.deps)).rejects.toThrow(
      "Unsupported plan for the conductor: system actor ops has steps; step break uses run"
    );
    expect(fixture.executor.handles).toEqual([]);
  });
});

describe("runFlow with mixed steps", () => {
  it("checks an expectation-only step after an agent step without a turn", async () => {
    const fixture = setup({
      turns: [done],
      flow: {
        steps: [
          { id: "act", do: "打開首頁" },
          { id: "verify", expect: [{ "web.url": { matches: "/" } }] },
        ],
      },
    });
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.verdict).toBe("passed");
    expect(fixture.runtime.sessions[0].instructions).toEqual(["Step act:\n打開首頁"]);
    expect(fixture.stages[0].expectRequests.map((request) => request.step)).toEqual(["verify"]);
  });
});

describe("runFlow log order", () => {
  it("keeps cause before effect when the stage's events lag behind its control API", async () => {
    const fixture = setup({
      flow: { steps: [{ id: "act", do: "點連結", expect: [{ "web.url": { matches: "/" } }] }] },
      turns: [tool],
      expects: [[pass]],
      // The stage logs the agent's action; its event stream delivers it later.
      onToolCall: async (call) => {
        fixture.stages[0].append({
          kind: "action",
          by: "agent",
          actor: "visitor",
          tool: call.tool,
          args: call.args,
          ok: true,
          ms: 1,
        });
        return { ok: true, data: {}, ms: 1 };
      },
      deps: { eventGraceMs: 500 },
    });
    const connect = fixture.deps.connectStage;
    fixture.deps.connectStage = (handle) => lagging(connect(handle), 15);
    await runFlow(fixture.plan, fixture.deps);

    const log = events(fixture.store, "run-1");
    expect(
      log
        .filter((event) =>
          ["view_opened", "step_started", "action", "expect_result", "step_finished"].includes(
            event.kind
          )
        )
        .map((event) => event.kind)
    ).toEqual(["view_opened", "step_started", "action", "expect_result", "step_finished"]);
    expect(log.map((event) => event.seq)).toEqual(log.map((_, index) => index + 1));
  });

  it("runs setup before views and recording, merges vars, and keeps storageState private", async () => {
    const fixture = setup({
      flow: {
        views: { web: { surface: "web", start: "/", isolation: "context" } },
        setup: [
          { hook: "auth.sign-in" },
          { hook: "workspace.ready", params: { id: "{{vars.workspaceId}}" } },
        ],
        steps: [
          {
            id: "open",
            do: "Open {{vars.workspaceId}}",
            expect: [{ "web.url": { matches: "{{vars.path}}" } }],
          },
        ],
      },
    });
    const order: string[] = [];
    const secret = "private-session-value";
    const stage = new FakeStage(fixture.clock, [pass]);
    fixture.deps.connectStage = () => {
      const open = stage.openView.bind(stage);
      stage.openView = async (request, signal) => {
        order.push("openView");
        return open(request, signal);
      };
      const record = stage.recordStart.bind(stage);
      stage.recordStart = async (request, signal) => {
        order.push("recordStart");
        return record(request, signal);
      };
      return stage;
    };
    const start = fixture.runtime.start.bind(fixture.runtime);
    fixture.runtime.start = async (options, signal) => {
      order.push("agent");
      return start(options, signal);
    };
    fixture.deps.hooks = {
      run: async (call, context): Promise<HookResult | void> => {
        order.push(context.phase + ":" + call.hook);
        if (call.hook === "auth.sign-in")
          return {
            vars: { workspaceId: "first", path: "/" },
            storageStates: { web: { cookies: [{ value: secret }] } },
          };
        if (context.phase === "setup") {
          expect(context.vars.workspaceId).toBe("first");
          expect(call.params).toEqual({ id: "first" });
          expect(context.actors.visitor.views).toEqual(["web"]);
          return { vars: { workspaceId: "second" } };
        }
        expect(context.vars).toEqual({ workspaceId: "second", path: "/" });
      },
    };
    expect((await runFlow(fixture.plan, fixture.deps)).verdict).toBe("passed");
    expect(order).toEqual([
      "setup:auth.sign-in",
      "setup:workspace.ready",
      "openView",
      "recordStart",
      "agent",
      "teardown:workspace.reset",
    ]);
    expect(stage.openRequests[0]).toMatchObject({ type: "page", isolation: "context" });
    const opened = stage.openRequests[0];
    if (opened.type !== "page") throw new Error("Expected page request");
    expect(opened.storageState).toEqual({ cookies: [{ value: secret }] });
    expect(fixture.runtime.sessions[0].instructions).toEqual(["Step open:\nOpen second"]);
    expect(stage.expectRequests[0].condition).toMatchObject({ matches: "/" });
    expect(
      JSON.stringify({
        starts: fixture.runtime.starts,
        run: fixture.store.getRun("run-1"),
        artifacts: stage.flushRequests,
      })
    ).not.toContain(secret);
  });

  it("logs control calls made by hooks once, as the hook's", async () => {
    const fixture = setup({ flow: { record: [] } });
    fixture.deps.hooks = {
      run: async (call, context) => {
        if (context.phase === "setup")
          await context.stage.openView({
            actor: "visitor",
            view: "signed-in",
            type: "page",
            url: "https://staging.example.test/",
          });
      },
    };
    await runFlow(fixture.plan, fixture.deps);
    expect(
      kinds(fixture.store, "run-1", "view_opened").map((event) => `${event.by}:${event.view}`)
    ).toEqual(["hook:signed-in", "conductor:web"]);
    expect(kinds(fixture.store, "run-1", "expect_result")).toHaveLength(2);
  });
});

describe("runFlow cancellation during cleanup", () => {
  it.each(["teardown", "release_leases", "flush_artifacts", "dispose_stage"] as const)(
    "cancels during %s and still finishes cleanup",
    async (action) => {
      const controller = new AbortController();
      const fixture = setup();
      const cancel = <T>(value: T) => {
        controller.abort();
        return value;
      };
      const { hooks, leases } = fixture.deps;
      if (action === "teardown")
        fixture.deps.hooks = {
          run: async (call, context) => {
            await hooks.run(call, context);
            if (context.phase === "teardown") controller.abort();
          },
        };
      if (action === "release_leases")
        fixture.deps.leases = {
          acquire: (spec, signal) => leases.acquire(spec, signal),
          release: async (lease) => cancel(await leases.release(lease)),
        };
      if (action === "flush_artifacts") {
        const connect = fixture.deps.connectStage;
        fixture.deps.connectStage = (handle) => {
          const stage = connect(handle);
          return override(stage, {
            flushArtifacts: async (request) => cancel(await stage.flushArtifacts(request)),
          });
        };
      }
      if (action === "dispose_stage") {
        const executor = fixture.executor;
        fixture.deps.executor = {
          provision: async (spec, signal) => {
            const handle = await executor.provision(spec, signal);
            const dispose = handle.asyncDispose.bind(handle);
            handle.asyncDispose = async () => cancel(await dispose());
            return handle;
          },
        };
      }

      const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
      expect(result.runs).toMatchObject([{ verdict: "canceled", reason: "Run canceled" }]);
      expect(events(fixture.store, "run-1").at(-1)).toMatchObject({ verdict: "canceled" });
      expectCleanedUp(fixture);
    }
  );

  it("does not retry a failed attempt canceled during its cleanup", async () => {
    const controller = new AbortController();
    const fixture = setup({ expects: [[miss]] });
    const hooks = fixture.deps.hooks;
    fixture.deps.hooks = {
      run: async (call, context) => {
        if (context.phase === "teardown") controller.abort();
        return hooks.run(call, context);
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(result.runs).toMatchObject([
      { verdict: "canceled", reason: "Step open failed with expect: URL is /; Run canceled" },
    ]);
  });
});

describe("runFlow interrupted work", () => {
  it("waits for an interrupted setup hook to stop before teardown", async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const setupDone = deferred();
    const fixture = setup();
    fixture.deps.hooks = {
      run: async (_call, context) => {
        if (context.phase === "teardown") return void order.push("teardown");
        order.push("setup-start");
        controller.abort();
        await setupDone.promise;
        order.push("setup-done");
      },
    };
    const running = runFlow(fixture.plan, fixture.deps, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["setup-start"]);
    setupDone.resolve();
    const result = await running;
    expect(order).toEqual(["setup-start", "setup-done", "teardown"]);
    expect(result.verdict).toBe("canceled");
    expectCleanedUp(fixture);
  });

  it("reports interrupted work that does not stop, and still cleans up", async () => {
    const controller = new AbortController();
    const fixture = setup({ deps: { stopTimeoutMs: 20 } });
    const hooks = fixture.deps.hooks;
    fixture.deps.hooks = {
      run: async (call, context, signal) => {
        if (context.phase === "teardown") return hooks.run(call, context, signal);
        controller.abort();
        return new Promise(() => {});
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(result.runs).toMatchObject([
      {
        verdict: "canceled",
        cleanupErrors: [
          { action: "teardown", message: "Interrupted work did not stop within 20ms" },
        ],
      },
    ]);
    expect(fixture.leases.released).toHaveLength(1);
    expect(fixture.executor.handles[0].disposeCount).toBe(1);
  });

  it("releases a lease granted after cancellation and reports its release failure", async () => {
    const controller = new AbortController();
    const granted = deferred();
    const fixture = setup();
    const leases = fixture.leases;
    fixture.deps.leases = {
      acquire: async (spec) => {
        controller.abort();
        await granted.promise;
        return leases.acquire(spec);
      },
      release: async (lease) => {
        await leases.release(lease);
        throw new Error(`Could not release ${lease.id}`);
      },
    };
    const running = runFlow(fixture.plan, fixture.deps, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    granted.resolve();
    const result = await running;
    expect(fixture.leases.released.map((lease) => lease.id)).toEqual(["lease-1"]);
    expect(result.runs[0]).toMatchObject({
      verdict: "canceled",
      cleanupErrors: [{ action: "release_leases", message: "Could not release lease-1" }],
    });
  });

  it("disposes a stage provisioned after cancellation", async () => {
    const controller = new AbortController();
    const provisioned = deferred();
    const fixture = setup();
    const executor = fixture.executor;
    fixture.deps.executor = {
      provision: async (spec) => {
        controller.abort();
        await provisioned.promise;
        return executor.provision(spec);
      },
    };
    const running = runFlow(fixture.plan, fixture.deps, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    provisioned.resolve();
    expect((await running).verdict).toBe("canceled");
    expect(executor.handles.map((handle) => handle.disposeCount)).toEqual([1]);
  });
});

describe("runFlow late resources during cleanup", () => {
  // The lease call ignores cancellation; teardown stops waiting for it after stopTimeoutMs.
  function lateLease(fixture: Fixture, controller: AbortController, granted: Promise<void>) {
    const leases = fixture.leases;
    fixture.deps.leases = {
      acquire: async (spec) => {
        controller.abort();
        await granted;
        return leases.acquire(spec);
      },
      release: (lease) => leases.release(lease),
    };
  }
  // Holds flush_artifacts, which runs after release_leases, until `arrive` has run.
  function holdFlush(fixture: Fixture, arrive: () => void) {
    const connect = fixture.deps.connectStage;
    fixture.deps.connectStage = (handle) => {
      const stage = connect(handle);
      return override(stage, {
        flushArtifacts: async (request) => {
          arrive();
          await new Promise((resolve) => setTimeout(resolve, 10));
          return stage.flushArtifacts(request);
        },
      });
    };
  }

  it("releases a lease that arrives after release_leases has run", async () => {
    const controller = new AbortController();
    const granted = deferred();
    const fixture = setup({ deps: { stopTimeoutMs: 5 } });
    lateLease(fixture, controller, granted.promise);
    holdFlush(fixture, granted.resolve);
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(fixture.leases.released.map((lease) => lease.id)).toEqual(["lease-1"]);
    expect(result.runs[0]).toMatchObject({
      verdict: "canceled",
      cleanupErrors: [{ action: "teardown", message: "Interrupted work did not stop within 5ms" }],
    });
  });

  it("reports a failed release of a lease that arrives after release_leases", async () => {
    const controller = new AbortController();
    const granted = deferred();
    const fixture = setup({ deps: { stopTimeoutMs: 5 } });
    lateLease(fixture, controller, granted.promise);
    const lateAcquire = fixture.deps.leases.acquire;
    fixture.deps.leases = {
      acquire: lateAcquire,
      // Slower than the rest of flush_artifacts, which must wait for it before finishing.
      release: async (lease) => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        throw new Error(`Could not release ${lease.id}`);
      },
    };
    holdFlush(fixture, granted.resolve);
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(result.runs[0].cleanupErrors).toEqual([
      { action: "teardown", message: "Interrupted work did not stop within 5ms" },
      { action: "flush_artifacts", message: "late release_leases: Could not release lease-1" },
    ]);
  });

  it("closes an agent session that arrives while dispose_stage runs", async () => {
    const controller = new AbortController();
    const started = deferred();
    const fixture = setup({ deps: { stopTimeoutMs: 5 } });
    const runtime = fixture.runtime;
    fixture.deps.runtime = {
      id: runtime.id,
      start: async (options) => {
        controller.abort();
        await started.promise;
        return runtime.start(options);
      },
    };
    const executor = fixture.executor;
    fixture.deps.executor = {
      provision: async (spec, signal) => {
        const handle = await executor.provision(spec, signal);
        const dispose = handle.asyncDispose.bind(handle);
        handle.asyncDispose = async () => {
          started.resolve();
          await new Promise((resolve) => setTimeout(resolve, 10));
          return dispose();
        };
        return handle;
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(result.verdict).toBe("canceled");
    expect(runtime.sessions).toHaveLength(1);
    expect(runtime.sessions[0].closed).toBe(true);
  });

  it("disposes a stage that arrives after cleanup has finished", async () => {
    const controller = new AbortController();
    const provisioned = deferred();
    const fixture = setup({ deps: { stopTimeoutMs: 5 } });
    const executor = fixture.executor;
    fixture.deps.executor = {
      provision: async (spec) => {
        controller.abort();
        await provisioned.promise;
        return executor.provision(spec);
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(result.runs[0].cleanupErrors).toMatchObject([{ action: "teardown" }]);
    provisioned.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(executor.handles.map((handle) => handle.disposeCount)).toEqual([1]);
  });
});

describe("runFlow recording events", () => {
  it("keeps the recording stop when a hook closes a recording view", async () => {
    const fixture = setup();
    const hooks = fixture.deps.hooks;
    fixture.deps.hooks = {
      run: async (call, context, signal) => {
        if (context.phase === "teardown") await context.stage.closeView({ view: "web" });
        return hooks.run(call, context, signal);
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.verdict).toBe("passed");
    expect(
      events(fixture.store, "run-1")
        .filter((event) =>
          ["view_opened", "record_started", "record_stopped", "view_closed"].includes(event.kind)
        )
        .map((event) => `${event.kind}:${event.by}`)
    ).toEqual([
      "view_opened:conductor",
      "record_started:conductor",
      "record_stopped:hook",
      "view_closed:hook",
    ]);
  });
});

describe("runFlow agent actions", () => {
  it.each([undefined, 1])(
    "counts rejected proposals in the budget without waiting for stage (%s)",
    async (budget) => {
      const fixture = setup({
        flow: {
          budget: { actions: budget },
          steps: [{ id: "act", do: "Read", expect: [{ "web.images_loaded": {} }] }],
        },
        turns: [
          [
            { kind: "tool_call", id: "rejected", tool: "web_click", args: {}, executed: false },
            { kind: "tool_call", id: "done", tool: "step_done", args: {} },
            { kind: "turn_end", reason: "done" },
          ],
        ],
        onToolCall: async (call) => {
          if (call.id === "done")
            fixture.stages[0].append({
              kind: "action",
              by: "agent",
              actor: "visitor",
              step: "act",
              tool: "step_done",
              args: {},
              ok: true,
              ms: 1,
            });
          return { ok: true, data: {}, ms: 1 };
        },
        deps: { actionEventsTimeoutMs: 5, retries: 0 },
      });
      const result = await runFlow(fixture.plan, fixture.deps);
      expect(result.verdict).toBe(budget === undefined ? "passed" : "error");
      if (budget !== undefined) expect(result.runs[0].errorReason).toBe("budget");
      expect(result.runs[0].usage?.actions).toBe(2);
      expect(kinds(fixture.store, "run-1", "action")).toHaveLength(1);
    }
  );

  // The tool call succeeds but the stage never reports its action; only the step's deadline or a cancel ends the wait.
  function silentTool(options: Setup = {}) {
    return setup({
      flow: { steps: [{ id: "act", do: "點連結", within: "20ms" }] },
      turns: [tool],
      onToolCall: async () => ({ ok: true, data: {}, ms: 1 }),
      ...options,
      deps: { actionEventsTimeoutMs: 60 * 60_000, ...options.deps },
    });
  }

  it("stops waiting for actions when the step deadline passes", async () => {
    const fixture = silentTool();
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs[0].reason).toBe("Step act failed with timeout: Step exceeded 20ms");
    expectCleanedUp(fixture);
  });

  it("stops waiting for actions when the run is canceled", async () => {
    const controller = new AbortController();
    const fixture = silentTool({ flow: { steps: [{ id: "act", do: "點連結" }] } });
    setTimeout(() => controller.abort(), 20);
    const result = await runFlow(fixture.plan, fixture.deps, controller.signal);
    expect(result.verdict).toBe("canceled");
    expectCleanedUp(fixture);
  });

  it.each([1, 10, 12])(
    "bounds diagnostics for %i undelivered tools without arguments",
    async (count) => {
      const missing = Array.from({ length: count }, (_, index) => ({
        kind: "tool_call" as const,
        id: `missing-${index}`,
        tool: "view_snapshot",
        args: { text: "private-argument" },
      }));
      const calls: TurnScript = [
        { kind: "tool_call", id: "delivered", tool: "view_snapshot", args: {} },
        ...missing,
        { kind: "tool_call", id: "done", tool: "step_done", args: {} },
        { kind: "turn_end", reason: "done" },
      ];
      const f = setup({
        flow: { steps: [{ id: "act", do: "Read" }] },
        turns: [calls],
        onToolCall: async (call) => {
          if (!call.id.startsWith("missing-"))
            f.stages[0].append({
              kind: "action",
              by: "agent",
              actor: "visitor",
              step: "act",
              tool: call.tool,
              args: {},
              ok: true,
              ms: 1,
            });
          return { ok: true, data: {}, ms: 1 };
        },
        deps: { actionEventsTimeoutMs: 5, retries: 0 },
      });
      const result = await runFlow(f.plan, f.deps);
      expect(result.verdict).toBe("error");
      const reason = result.runs[0].reason!;
      const entries = JSON.parse(reason.match(/: (\[.*\])$/)![1]);
      expect(entries).toHaveLength(Math.min(count, 10));
      expect(entries).toEqual(missing.slice(0, 10).map(({ id, tool }) => ({ id, tool })));
      expect(reason).toContain(
        `unmatched runtime tool calls (total ${count}, showing first 10; stage correlation by name)`
      );
      expect(kinds(f.store, "run-1", "step_finished")[0]).toMatchObject({
        reason: expect.stringContaining(reason.slice(reason.indexOf("unmatched runtime"))),
      });
      expect(JSON.stringify(f.store.getRun("run-1"))).not.toContain("private-argument");
    }
  );

  it("fails the step when the stage delivers the turn's actions too late", async () => {
    const fixture = setup({
      flow: { steps: [{ id: "act", do: "點連結", expect: [{ "web.url": { matches: "/" } }] }] },
      turns: [tool],
      onToolCall: async (call) => {
        fixture.stages[0].append({
          kind: "action",
          by: "agent",
          tool: call.tool,
          args: {},
          ok: true,
          ms: 1,
        });
        return { ok: true, data: {}, ms: 1 };
      },
      deps: { actionEventsTimeoutMs: 5, eventGraceMs: 100 },
    });
    const connect = fixture.deps.connectStage;
    fixture.deps.connectStage = (handle) => lagging(connect(handle), 30);
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.runs[0]).toMatchObject({
      verdict: "error",
      reason:
        'Step act failed with error: Stage did not deliver the turn\'s agent actions within 5ms; unmatched runtime tool calls (total 1, showing first 10; stage correlation by name): [{"id":"t1","tool":"web_click"}]',
    });
    expect(fixture.stages[0].expectRequests).toEqual([]);
    // The action still reaches the log; the step did not pretend it was in order.
    expect(kinds(fixture.store, "run-1", "action")).toHaveLength(1);
  });
});

describe("runFlow secrets", () => {
  it("sends only selected stage credentials, sessions and Telegram tokens before their use", async () => {
    const remoteValues: string[][] = [];
    const hostSecret = "host-model-secret";
    const hookSecret = "host-hook-password";
    const session = "selected-session-cookie";
    const telegram = "selected-telegram-token";
    const f = setup({
      flow: {
        actors: { visitor: { views: ["web", "tg"], lease: "qa-1" } },
        views: { web: { surface: "web" }, tg: { surface: "telegram" } },
      },
      turns: [[{ kind: "text", text: `${hostSecret} ${hookSecret}` }, ...done], done],
      deps: {
        secrets: [hostSecret],
        stageSecrets: ["selected-system-secret"],
        leases: {
          acquire: async (spec) => ({
            id: "lease",
            runId: spec.runId,
            actor: spec.actor,
            resources: {
              "qa-1": { token: telegram, username: "qa_bot", password: hookSecret, chatId: "-10" },
            },
          }),
          release: async () => {},
        },
        hooks: {
          run: async (_call, context) =>
            context.phase === "setup"
              ? { storageStates: { web: { cookies: [{ value: session }] } } }
              : undefined,
        },
      },
    });
    const stage = Object.assign(new FakeStage(f.clock, [pass, pass]), {
      addRedactions: async ({ values }: { values: string[] }) => {
        remoteValues.push([...values]);
        return { ok: true as const };
      },
    });
    const open = stage.openView.bind(stage);
    stage.openView = async (request, signal) => {
      expect(remoteValues.at(-1)).toContain(request.type === "page" ? session : telegram);
      return open(request, signal);
    };
    f.deps.connectStage = () => stage;
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict, JSON.stringify(result)).toBe("passed");
    expect(remoteValues.at(-1)).toEqual(
      expect.arrayContaining([session, telegram, "selected-system-secret"])
    );
    expect(JSON.stringify(remoteValues)).not.toContain(hostSecret);
    expect(JSON.stringify(remoteValues)).not.toContain(hookSecret);
    const stored = JSON.stringify(f.store.getRun("run-1"));
    for (const secret of [hostSecret, hookSecret, session, telegram])
      expect(stored).not.toContain(secret);
  });

  it("redacts every non-public lease string from events and cleanup failures", async () => {
    const credentials = {
      session: "private-session-data",
      auth: "private-auth-data",
      credential: "private-credential-data",
      apiHash: "private-api-hash-data",
      pass: "private-pass-data",
      custom: { nested: ["private-unclassified-data"], email: "private-nested-email" },
    };
    const secrets = Object.values(credentials).flatMap((value) =>
      typeof value === "string" ? [value] : [...value.nested, value.email]
    );
    const text = `${secrets.join(" ")} public@example.test public-workspace public-user public-chat public-guild public-channel public-address`;
    const fixture = setup({ turns: [[{ kind: "text", text }, ...done], done] });
    const leases = fixture.leases;
    fixture.deps.leases = {
      acquire: async (spec, signal) => ({
        ...(await leases.acquire(spec, signal)),
        resources: { legacy: { legacyCredential: "private-legacy-data" } },
        allocations: [
          {
            actor: "visitor",
            kind: "app-user",
            resource: "qa-test",
            value: {
              ...credentials,
              email: "public@example.test",
              workspace: "public-workspace",
              username: "public-user",
              chatId: "public-chat",
              guildId: "public-guild",
              channelId: "public-channel",
              address: "public-address",
            },
          },
        ],
      }),
      release: async () => {
        throw new Error(`${text} private-legacy-data`);
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps);
    const stored = JSON.stringify(fixture.store.getRun("run-1"));
    for (const secret of [...secrets, "private-legacy-data"]) {
      expect(stored).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(kinds(fixture.store, "run-1", "agent_text")[0]).toMatchObject({
      text: `${secrets.map(() => "[redacted]").join(" ")} public@example.test public-workspace public-user public-chat public-guild public-channel public-address`,
    });
  });

  it("redacts stage tokens from failures before they reach the run store", async () => {
    const fixture = setup();
    fixture.deps.runtime = {
      id: "failing",
      start: async (options) => {
        throw new Error(`Stage auth failed for ${options.mcp.token}`);
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps);
    const stored = fixture.store.getRun("run-1")!;
    expect(result.runs[0].reason).toBe("Stage auth failed for [redacted]");
    expect(stored.result?.reason).toBe("Stage auth failed for [redacted]");
    expect(JSON.stringify(stored)).not.toContain("fake-actor-1-visitor");
  });

  it("redacts stage tokens and declared secrets from events and cleanup errors", async () => {
    const fixture = setup({
      turns: [[{ kind: "text", text: "key sk-test-123 and fake-conductor-1" }, ...tool]],
      onToolCall: async (call) => {
        fixture.stages[0].append({
          kind: "action",
          by: "agent",
          actor: "visitor",
          tool: call.tool,
          args: { token: "fake-actor-1-visitor" },
          ok: true,
          ms: 1,
        });
        return { ok: true, data: {}, ms: 1 };
      },
      deps: { secrets: ["sk-test-123"] },
    });
    const leases = fixture.leases;
    fixture.deps.leases = {
      acquire: (spec, signal) => leases.acquire(spec, signal),
      release: async () => {
        throw new Error("Lease server rejected fake-conductor-1");
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps);
    const stored = JSON.stringify(fixture.store.getRun("run-1"));
    for (const secret of ["sk-test-123", "fake-conductor-1", "fake-actor-1-visitor"])
      expect(stored).not.toContain(secret);
    expect(kinds(fixture.store, "run-1", "agent_text")).toMatchObject([
      { text: "key [redacted] and [redacted]" },
    ]);
    expect(kinds(fixture.store, "run-1", "action")).toMatchObject([
      { args: { token: "[redacted]" } },
    ]);
    expect(result.runs[0].cleanupErrors).toEqual([
      { action: "release_leases", message: "Lease server rejected [redacted]" },
    ]);
  });
  it("preserves JSON keys even when they match a registered secret", async () => {
    const fixture = setup({
      turns: [tool],
      onToolCall: async (call) => {
        fixture.stages[0].append({
          kind: "action",
          by: "agent",
          actor: "visitor",
          tool: call.tool,
          args: { "fake-actor-1-visitor": "present", "sk-test-123": "also" },
          ok: true,
          ms: 1,
        });
        return { ok: true, data: {}, ms: 1 };
      },
      deps: { secrets: ["sk-test-123"] },
    });
    await runFlow(fixture.plan, fixture.deps);
    expect(kinds(fixture.store, "run-1", "action")).toMatchObject([
      { args: { "fake-actor-1-visitor": "present", "sk-test-123": "also" } },
    ]);
  });
});

describe("parseDuration", () => {
  it.each([
    ["250ms", 250],
    ["1.5s", 1_500],
    ["5m", 300_000],
    ["1h", 3_600_000],
  ])("parses %s", (value, ms) => expect(parseDuration(value)).toBe(ms));

  it("rejects other input", () => {
    expect(() => parseDuration("5 minutes")).toThrow("Invalid duration: 5 minutes");
  });
});

async function collect(stage: StageClient): Promise<RunEvent[]> {
  const result: RunEvent[] = [];
  for await (const event of stage.events(0)) result.push(event);
  return result;
}

// Delivers new events as they appear and keeps listening until aborted, like an SSE adapter.
function streaming(stage: StageClient): StageClient {
  return new Proxy(stage, {
    get(target, property, receiver) {
      if (property !== "events") return Reflect.get(target, property, receiver);
      return async function* (afterSeq: number, signal?: AbortSignal) {
        let cursor = afterSeq;
        while (!signal?.aborted) {
          for await (const event of target.events(cursor, signal)) {
            cursor = event.seq;
            yield event;
          }
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      };
    },
  });
}

// Delivers each read of the stage's events after a delay, like a slow network adapter.
function lagging(stage: StageClient, ms: number): StageClient {
  return override(stage, {
    events: async function* (afterSeq: number, signal?: AbortSignal) {
      await new Promise((resolve) => setTimeout(resolve, ms));
      yield* stage.events(afterSeq, signal);
    },
  });
}

function override(stage: StageClient, methods: Partial<StageClient>): StageClient {
  return new Proxy(stage, {
    get: (target, property, receiver) =>
      property in methods
        ? methods[property as keyof StageClient]
        : Reflect.get(target, property, receiver),
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

it("configures pixel permissions before discovery and overrides each step for a pixel run", async () => {
  const fixture = setup({ deps: { level: "pixel" } });
  const originalPlan = structuredClone(fixture.plan);
  const start = fixture.runtime.start.bind(fixture.runtime);
  vi.spyOn(fixture.runtime, "start").mockImplementation(async (...args) => {
    expect(fixture.stages[0].stepRequests[0]).toMatchObject({
      actor: "visitor",
      step: "open",
      level: "pixel",
    });
    return start(...args);
  });
  expect(await runFlow(fixture.plan, fixture.deps)).toMatchObject({ verdict: "passed" });
  expect(fixture.plan).toEqual(originalPlan);
  expect(fixture.stages[0].stepRequests).toEqual([
    { actor: "visitor", step: "open", level: "pixel" },
    { actor: "visitor", step: "read", level: "pixel" },
  ]);
  expect(
    fixture.runtime.sessions[0].instructions.every((instruction) =>
      instruction.includes("Use only screenshots and screen_* tools")
    )
  ).toBe(true);
});

it("restarts tool discovery when a step changes operation level", async () => {
  const fixture = setup();
  fixture.plan.lanes[0].steps[0].level = "pixel";
  expect(await runFlow(fixture.plan, fixture.deps)).toMatchObject({ verdict: "passed" });
  expect(fixture.runtime.starts).toHaveLength(2);
  expect(fixture.runtime.sessions.every((session) => session.closed)).toBe(true);
  expect(fixture.stages[0].stepRequests.map((request) => request.level)).toEqual([
    "pixel",
    "hybrid",
  ]);
});

// Each actor gets its own scripted turns and tool handler, as each lane has its own session.
class ActorRuntime implements AgentRuntime {
  readonly id = "actors";
  readonly runtimes = new Map<string, ScriptedRuntime>();
  get sessions(): ScriptedSession[] {
    return [...this.runtimes.values()].flatMap((runtime) => runtime.sessions);
  }
  constructor(
    private readonly turns: Readonly<Record<string, TurnScript[]>>,
    private readonly onToolCall?: (
      actor: string,
      call: Parameters<ScriptedToolHandler>[0],
      signal?: AbortSignal
    ) => Promise<ToolResult>
  ) {}
  start(options: AgentStartOptions, signal?: AbortSignal): Promise<AgentSession> {
    const { actor } = options;
    const handler = this.onToolCall;
    const runtime =
      this.runtimes.get(actor) ??
      new ScriptedRuntime(
        this.turns[actor] ?? [],
        handler && ((call, toolSignal) => handler(actor, call, toolSignal))
      );
    this.runtimes.set(actor, runtime);
    return runtime.start(options, signal);
  }
}

const call = (tool: string, args: JsonObject = {}): TurnScript => [
  { kind: "tool_call", id: tool, tool, args },
  { kind: "turn_end", reason: "done" },
];

function lanes(
  steps: NonNullable<FlowInput["steps"]>,
  turns: Record<string, TurnScript[]>,
  onToolCall?: ConstructorParameters<typeof ActorRuntime>[1],
  options: Setup = {}
) {
  const runtime = new ActorRuntime(turns, onToolCall);
  const fixture = setup({
    ...options,
    flow: {
      actors: {
        alice: { views: ["web"], lease: "alice-account" },
        bob: { views: ["web"], lease: "bob-account" },
      },
      steps,
      ...options.flow,
    },
    deps: { runtime, waitForPollMs: 1, ...options.deps },
  });
  return { ...fixture, runtime };
}

// Appends the agent action the real stage would log for a tool call.
function act(
  fixture: Pick<Fixture, "stages">,
  actor: string,
  tool: string,
  args: JsonObject = {}
): ToolResult {
  const stage = fixture.stages.at(-1)!;
  stage.append({
    kind: "action",
    by: "agent",
    actor,
    step: stage.currentSteps.get(actor),
    tool,
    args,
    ok: true,
    ms: 0,
  });
  return { ok: true, data: {}, ms: 0 };
}

function timeline(store: MemoryRunStore, runId = "run-1"): string[] {
  return events(store, runId).flatMap((event) =>
    event.kind === "step_started" || event.kind === "step_finished"
      ? [`${event.kind === "step_started" ? "start" : "end"} ${event.actor}.${event.step}`]
      : []
  );
}

describe("runFlow with several lanes", () => {
  it("runs independent lanes at the same time, each with its own session and lease", async () => {
    const invoked = new Set<string>();
    let bothActing!: () => void;
    const together = new Promise<void>((resolve) => (bothActing = resolve));
    const f = lanes(
      [
        { id: "a", actor: "alice", do: "看首頁" },
        { id: "b", actor: "bob", do: "看首頁" },
      ],
      { alice: [call("web_click")], bob: [call("web_click")] },
      async (actor) => {
        invoked.add(actor);
        if (invoked.size === 2) bothActing();
        // Neither tool call returns until both lanes are acting: a sequential conductor hangs.
        await together;
        return act(f, actor, "web_click");
      }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    expect(timeline(f.store).slice(0, 2)).toEqual(["start alice.a", "start bob.b"]);
    expect(f.runtime.runtimes.get("alice")!.starts[0]).toMatchObject({ actor: "alice" });
    expect(f.runtime.runtimes.get("bob")!.starts[0]).toMatchObject({ actor: "bob" });
    expect(f.executor.provisions[0].actors).toEqual(["alice", "bob"]);
    expect(f.leases.acquired.map((spec) => [spec.actor, spec.resources])).toEqual([
      ["alice", ["alice-account", "bob-account"]],
    ]);
    // Both actors declare web, so each gets its own view, named after the actor.
    expect(f.stages[0].openRequests.map(({ actor, view }) => [actor, view])).toEqual([
      ["alice", "alice.web"],
      ["bob", "bob.web"],
    ]);
    expectCleanedUp(f);
  });

  it("leases every actor's resources at once and gives each actor only its own", async () => {
    const f = lanes(
      [
        { id: "a", actor: "alice", do: "以 {{lease.alice-account.email}} 登入" },
        { id: "b", actor: "bob", do: "以 {{lease.bob-account.email}} 登入" },
      ],
      { alice: [done], bob: [done] },
      undefined,
      { flow: { setup: [{ hook: "workspace.ready" }] } }
    );
    f.deps.leases = {
      acquire: async (spec) => ({
        id: "lease-1",
        runId: spec.runId,
        actor: spec.actor,
        resources: {
          "alice-account": { email: "alice@example.test" },
          "bob-account": { email: "bob@example.test" },
        },
      }),
      release: async () => {},
    };
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    const { leases } = f.hooks.calls[0].context;
    expect(leases.alice.resources).toEqual({ "alice-account": { email: "alice@example.test" } });
    expect(leases.bob.resources).toEqual({ "bob-account": { email: "bob@example.test" } });
    expect(f.runtime.runtimes.get("bob")!.sessions[0].instructions[0]).toContain(
      "以 bob@example.test 登入"
    );
    expect(events(f.store, "run-1").find((event) => event.kind === "lease_acquired")).toMatchObject(
      {
        resources: [
          { actor: "alice", kind: "named", resource: "alice-account" },
          { actor: "bob", kind: "named", resource: "bob-account" },
        ],
      }
    );
    expect(
      events(f.store, "run-1").find((event) => event.kind === "lease_requested")
    ).toMatchObject({
      resources: [
        { actor: "alice", kind: "named", count: 1, resource: "alice-account", step: "a" },
        { actor: "bob", kind: "named", count: 1, resource: "bob-account", step: "b" },
      ],
    });
  });

  it("starts a step after another lane's step it names in after", async () => {
    const f = lanes(
      [
        { id: "code", actor: "alice", do: "產生綁定碼" },
        { id: "bind", actor: "alice", do: "綁定群組" },
        { id: "refused", actor: "bob", after: "bind", do: "試著解除綁定" },
      ],
      { alice: [done, done], bob: [done] }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    expect(timeline(f.store)).toEqual([
      "start alice.code",
      "end alice.code",
      "start alice.bind",
      "end alice.bind",
      "start bob.refused",
      "end bob.refused",
    ]);
  });

  it.each(["agent", "program"] as const)("releases a wait_for signal sent by %s", async (by) => {
    const f = lanes(
      [
        { id: "bind", actor: "alice", do: "綁定後發出 bound" },
        { id: "confirm", actor: "alice", do: "確認畫面" },
        { id: "refused", actor: "bob", wait_for: "alice.bound", do: "試著解除綁定" },
      ],
      { alice: [call("signal_send", { name: "bound" }), done], bob: [done] },
      async (actor, toolCall) =>
        by === "agent"
          ? act(f, actor, toolCall.tool, toolCall.args)
          : (
              await f.stages[0].executeTools({
                calls: [{ actor, tool: toolCall.tool, args: toolCall.args }],
              })
            ).results[0]
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    const order = timeline(f.store);
    expect(order.indexOf("start bob.refused")).toBeGreaterThan(order.indexOf("start alice.bind"));
    expect(kinds(f.store, "run-1", "action")).toMatchObject([
      { by, actor: "alice", step: "bind", tool: "signal_send", args: { name: "bound" } },
    ]);
  });

  it("polls the stage until a wait_for condition holds before the agent acts", async () => {
    const f = lanes(
      [
        {
          id: "notified",
          actor: "alice",
          wait_for: { "web.visible": { text: "告警" } },
          do: "打開",
        },
      ],
      { alice: [done] },
      undefined,
      { expects: [[miss, miss, pass]] }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    expect(f.stages[0].expectRequests).toEqual(
      Array(3).fill({
        actor: "alice",
        view: "alice.web",
        step: "notified",
        condition: { type: "web.visible", text: "告警", view: "alice.web" },
      })
    );
    expect(f.runtime.runtimes.get("alice")!.sessions[0].instructions).toHaveLength(1);
  });

  it("fails a step whose wait_for condition never holds within the step", async () => {
    const f = lanes(
      [
        {
          id: "notified",
          actor: "alice",
          within: "30ms",
          wait_for: { "web.visible": { text: "告警" } },
          do: "打開",
        },
      ],
      { alice: [done] },
      undefined,
      { expects: [Array(1000).fill(miss)], deps: { waitForPollMs: 5 } }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs[0].reason).toBe(
      "Step notified failed with timeout: Step notified wait_for condition did not hold in time"
    );
    expect(f.runtime.sessions).toEqual([]);
  });

  it("detects a deadlock at once and reports what every lane waits for", async () => {
    const f = lanes(
      [
        { id: "ask", actor: "alice", wait_for: "bob.ready", do: "發問" },
        { id: "answer", actor: "bob", wait_for: "alice.ready", do: "回答" },
      ],
      { alice: [done], bob: [done] }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result).toMatchObject({ verdict: "error", runs: [{ attempt: 1 }] });
    const reason =
      "Deadlock: alice at step ask waits for signal bob.ready; bob at step answer waits for signal alice.ready";
    expect(result.runs[0].reason).toBe(reason);
    expect(kinds(f.store, "run-1", "deadlock")).toMatchObject([
      {
        by: "conductor",
        lanes: [
          { actor: "alice", step: "ask", waitsFor: ["signal bob.ready"] },
          { actor: "bob", step: "answer", waitsFor: ["signal alice.ready"] },
        ],
      },
    ]);
    expect(kinds(f.store, "run-1", "run_finished")).toMatchObject([{ verdict: "error", reason }]);
    expect(timeline(f.store)).toEqual([]);
    expect(f.runtime.sessions).toEqual([]);
    expectCleanedUp(f);
  });

  it("detects a deadlock once the lane that could signal has finished", async () => {
    const f = lanes(
      [
        { id: "bind", actor: "alice", do: "綁定，但忘了發 signal" },
        { id: "refused", actor: "bob", wait_for: "alice.bound", do: "試著解除綁定" },
      ],
      { alice: [done], bob: [done] }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.runs[0].reason).toBe(
      "Deadlock: alice has finished; bob at step refused waits for signal alice.bound"
    );
    expect(timeline(f.store)).toEqual(["start alice.bind", "end alice.bind"]);
  });

  it("stops the other lanes when one lane's step fails, then retries", async () => {
    const f = lanes(
      [
        { id: "check", actor: "alice", expect: [{ "web.url": { matches: "/done" } }] },
        { id: "wait", actor: "bob", do: "一直等" },
      ],
      { bob: [call("web_wait_for")] },
      () => new Promise(() => {}),
      { expects: [[miss], [miss]] }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("failed");
    expect(result.runs.map((run) => run.verdict)).toEqual(["failed", "failed"]);
    // bob's step was stopped midway: it has no finish and does not count towards the verdict.
    expect(timeline(f.store)).toEqual(["start alice.check", "start bob.wait", "end alice.check"]);
    expect(kinds(f.store, "run-1", "step_finished")).toMatchObject([
      { actor: "alice", step: "check", status: "failed" },
    ]);
    expectCleanedUp(f, 2);
  });

  it("passes saved blackboard vars into another lane's instruction", async () => {
    const f = lanes(
      [
        { id: "code", actor: "alice", do: "產生綁定碼", save: { bind_code: "畫面上的綁定碼" } },
        { id: "bind", actor: "bob", after: "code", do: "傳送 {{vars.alice.bind_code}}" },
      ],
      { alice: [call("vars_set", { name: "bind_code", value: "4821" })], bob: [done] },
      async (actor, toolCall) => act(f, actor, toolCall.tool, toolCall.args)
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    expect(f.runtime.runtimes.get("alice")!.sessions[0].instructions[0]).toContain(
      "save these values with vars_set, one call per name:\n- bind_code: 畫面上的綁定碼"
    );
    expect(f.runtime.runtimes.get("bob")!.sessions[0].instructions).toEqual([
      "Step bind:\n傳送 4821",
    ]);
  });

  it("resolves counted actors' saved variables independently at runtime", async () => {
    const f = lanes(
      [
        { id: "save", actor: "member", do: "Read token", save: { token: "The token" } },
        {
          id: "use",
          actor: "member",
          after: "save",
          do: "Use {{vars.member.token}}",
          expect: [{ "web.visible": { text: "{{vars.member.token}}" } }],
        },
      ],
      {
        "member-1": [call("vars_set", { name: "token", value: "{{vars.literal}}" }), done],
        "member-2": [call("vars_set", { name: "token", value: "second" }), done],
      },
      async (actor, toolCall) => act(f, actor, toolCall.tool, toolCall.args),
      {
        flow: {
          actors: { member: { count: 2, views: ["web"] } },
          expect_always: [{ "web.visible": { text: "{{ vars.member.token }}" } }],
        },
        expects: [[pass, pass, pass, pass, pass, pass]],
        deps: { retries: 0 },
      }
    );
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    for (const [actor, token] of [
      ["member-1", "{{vars.literal}}"],
      ["member-2", "second"],
    ]) {
      expect(f.runtime.runtimes.get(actor)!.sessions[0].instructions[1]).toBe(
        `Step use-${actor}:\nUse ${token}`
      );
      const requests = f.stages[0].expectRequests.filter((request) => request.actor === actor);
      expect(requests).toHaveLength(3);
      for (const request of requests)
        expect(request.condition).toMatchObject({ type: "web.visible", text: token });
    }
  });

  it("fails a step whose agent did not save what the step declares", async () => {
    const f = lanes(
      [{ id: "code", actor: "alice", do: "產生綁定碼", save: { bind_code: "畫面上的綁定碼" } }],
      { alice: [done] }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs[0].reason).toBe(
      "Step code failed with error: Agent did not save bind_code with vars_set"
    );
  });
});

describe("runFlow lane cleanup and blackboard checks", () => {
  // Resolves only when its signal aborts, like an adapter still starting its agent.
  function stuckStart(signals: AbortSignal[]): AgentRuntime["start"] {
    return async (_options, signal) => {
      signals.push(signal!);
      return new Promise<AgentSession>((_resolve, reject) =>
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })
      );
    };
  }

  it("reports a session that fails to close as a dispose_stage failure", async () => {
    const fixture = setup({ turns: [done, done] });
    const start = fixture.runtime.start.bind(fixture.runtime);
    fixture.deps.runtime = {
      id: "closing",
      start: async (options, signal) => {
        const session = await start(options, signal);
        const close = session.close.bind(session);
        session.close = async () => {
          await close();
          throw new Error("close broke");
        };
        return session;
      },
    };
    const result = await runFlow(fixture.plan, fixture.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs[0].cleanupErrors).toEqual([
      { action: "dispose_stage", message: "Agent session for visitor did not close: close broke" },
    ]);
    expect(kinds(fixture.store, "run-1", "run_finished")).toMatchObject([
      {
        verdict: "error",
        reason: "dispose_stage failed: Agent session for visitor did not close: close broke",
      },
    ]);
  });

  it("stops an agent that is still starting when another lane's step fails", async () => {
    const signals: AbortSignal[] = [];
    const bobStarting = deferred();
    const runtime: AgentRuntime = {
      id: "stuck",
      start: async (options, signal) => {
        bobStarting.resolve();
        return stuckStart(signals)(options, signal);
      },
    };
    const f = lanes(
      [
        { id: "check", actor: "alice", expect: [{ "web.url": { matches: "/done" } }] },
        { id: "start", actor: "bob", do: "開始" },
      ],
      {},
      undefined,
      { deps: { runtime, retries: 0 } }
    );
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      override(connect(handle), {
        expect: async () => {
          await bobStarting.promise;
          return miss;
        },
      });
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("failed");
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(f.executor.handles[0].disposed).toBe(true);
  });

  it("bounds an agent's start by the step's within", async () => {
    const signals: AbortSignal[] = [];
    const f = lanes([{ id: "start", actor: "bob", do: "開始", within: "20ms" }], {}, undefined, {
      deps: { runtime: { id: "stuck", start: stuckStart(signals) } },
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs[0].reason).toBe("Step start failed with timeout: Step exceeded 20ms");
    expect(signals[0].aborted).toBe(true);
  });

  // Alice's first session never finishes closing when her second step changes level.
  function stuckLevelClose(closing: { resolve: () => void }): AgentRuntime {
    let starts = 0;
    return {
      id: "stuck-close",
      start: async () => {
        const session = new ScriptedSession([done, done]);
        if (++starts === 1)
          session.close = () => {
            closing.resolve();
            return new Promise<void>(() => {});
          };
        return session;
      },
    };
  }

  it("bounds closing the previous session on a level change by the step's within", async () => {
    const closing = deferred();
    const f = lanes(
      [
        { id: "one", actor: "alice", do: "第一步", level: "semantic" },
        { id: "two", actor: "alice", do: "第二步", level: "pixel", within: "20ms" },
      ],
      {},
      undefined,
      { deps: { runtime: stuckLevelClose(closing), stopTimeoutMs: 5 } }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs[0].reason).toBe(
      "Step two failed with timeout: Step exceeded 20ms; " +
        "dispose_stage failed: Agent session for alice did not close within 5ms"
    );
    expect(result.runs[0].cleanupErrors).toEqual([
      { action: "dispose_stage", message: "Agent session for alice did not close within 5ms" },
    ]);
    expect(f.executor.handles[0].disposed).toBe(true);
  });

  it("stops closing the previous session on a level change when another lane's step fails", async () => {
    const closing = deferred();
    const f = lanes(
      [
        { id: "one", actor: "alice", do: "第一步", level: "semantic" },
        { id: "two", actor: "alice", do: "第二步", level: "pixel" },
        { id: "check", actor: "bob", expect: [{ "web.url": { matches: "/done" } }] },
      ],
      {},
      undefined,
      { deps: { runtime: stuckLevelClose(closing), stopTimeoutMs: 5, retries: 0 } }
    );
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      override(connect(handle), {
        expect: async () => {
          await closing.promise;
          return miss;
        },
      });
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs[0].reason).toContain("Step check failed with expect");
    expect(result.runs[0].cleanupErrors).toEqual([
      { action: "dispose_stage", message: "Agent session for alice did not close within 5ms" },
    ]);
    expect(f.executor.handles[0].disposed).toBe(true);
  });

  it("fails a step that declares save but writes nothing, even if an earlier step did", async () => {
    const f = lanes(
      [
        { id: "first", actor: "alice", do: "存舊碼", save: { code: "第一個碼" } },
        { id: "second", actor: "alice", do: "存新碼", save: { code: "第二個碼" } },
        { id: "use", actor: "alice", do: "使用 {{vars.alice.code}}" },
      ],
      { alice: [call("vars_set", { name: "code", value: "old" }), done, done] },
      async (actor, toolCall) => act(f, actor, toolCall.tool, toolCall.args)
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs[0].reason).toBe(
      "Step second failed with error: Agent did not save code with vars_set"
    );
  });
});

describe("typed leases and run markers", () => {
  it("requests all kinds once and resolves public lease fields and one marker across hooks, steps and events", async () => {
    const acquire = vi.fn(
      async (spec: LeaseSpec): Promise<Lease> => ({
        id: "lease-typed",
        runId: spec.runId,
        actor: spec.actor,
        resources: {},
        allocations: [
          {
            actor: "visitor",
            kind: "app-user",
            resource: "qa-3",
            value: { email: "fake@example.test", token: "private-token" },
          },
          {
            actor: "$flow",
            kind: "telegram-group",
            resource: "group-1",
            value: { chatId: "fake-group" },
          },
        ],
      })
    );
    const release = vi.fn(async () => {});
    const f = setup({
      flow: {
        lease: "telegram-group",
        actors: { visitor: { views: ["web"], lease: "app-user+telegram-user" } },
        setup: [
          {
            hook: "workspace.ready",
            params: {
              marker: "{{run.marker}}",
              email: "{{lease.appUser}}",
              group: "{{lease.telegram.group}}",
            },
          },
        ],
        steps: [
          {
            id: "mark",
            do: "Send {{run.marker}} to {{lease.telegram.group}}",
            expect: [{ "web.visible": { text: "{{run.marker}}" } }],
          },
        ],
      },
      deps: { leases: { acquire, release } },
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    expect(acquire).toHaveBeenCalledExactlyOnceWith(
      {
        runId: "run-1",
        actor: "visitor",
        resources: [],
        requests: [
          { actor: "visitor", kind: "app-user" },
          { actor: "visitor", kind: "telegram-user" },
          { actor: "$flow", kind: "telegram-group" },
        ],
      },
      expect.any(AbortSignal)
    );
    const marker = f.hooks.calls[0].context.marker!;
    expect(marker).toMatch(/^qa-[a-f0-9]{16}$/);
    expect(f.hooks.calls[0].params).toEqual({
      marker,
      email: "fake@example.test",
      group: "fake-group",
    });
    expect(f.runtime.sessions[0].instructions[0]).toContain(`Send ${marker} to fake-group`);
    expect(f.stages[0].expectRequests[0].condition).toMatchObject({ text: marker });
    expect(f.hooks.calls[0].context.leases.$flow.allocations).toHaveLength(1);
    expect(JSON.stringify(events(f.store, "run-1"))).toContain(marker);
    expect(JSON.stringify(events(f.store, "run-1"))).not.toContain("private-token");
    expect(events(f.store, "run-1").find((event) => event.kind === "lease_acquired")).toMatchObject(
      {
        resources: [
          { actor: "visitor", kind: "app-user", resource: "qa-3" },
          { actor: "$flow", kind: "telegram-group", resource: "group-1" },
        ],
      }
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("records what a run waits for before it asks the pool, without any value", async () => {
    let grant = (_lease: Lease) => {};
    const f = setup({
      flow: {
        lease: "app-user+app-user",
        actors: { visitor: { views: ["web"], lease: "app-user" } },
        steps: [{ id: "mark", do: "Open the page" }],
      },
      deps: {
        leases: {
          acquire: (spec) => {
            // The request is already in the log when the pool is asked.
            return new Promise<Lease>((resolve) => {
              grant = () =>
                resolve({
                  id: "lease-1",
                  runId: spec.runId,
                  actor: spec.actor,
                  resources: {},
                  allocations: [],
                });
            });
          },
          release: async () => {},
        },
      },
    });
    const running = runFlow(f.plan, f.deps);
    const requests = () =>
      events(f.store, "run-1").filter((event) => event.kind === "lease_requested");
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    const waiting = events(f.store, "run-1");
    expect(requests()[0]).toMatchObject({
      by: "conductor",
      resources: [
        // The actor's own request names its first step; a flow-level lease belongs to no step.
        { actor: "visitor", kind: "app-user", count: 1, step: "mark" },
        { actor: "$flow", kind: "app-user", count: 2 },
      ],
    });
    expect(waiting.filter((event) => event.kind === "run_phase").at(-1)).toMatchObject({
      phase: "leasing",
    });
    grant({} as Lease);
    await running;
    expect(
      events(f.store, "run-1")
        .filter((event) => event.kind.startsWith("lease_"))
        .map((event) => event.kind)
    ).toEqual(["lease_requested", "lease_acquired"]);
  });

  it("records no request for a flow without leases", async () => {
    const f = setup({ flow: { actors: { visitor: { views: ["web"] } } } });
    await runFlow(f.plan, f.deps);
    expect(events(f.store, "run-1").filter((event) => event.kind.startsWith("lease_"))).toEqual([]);
  });

  it.each([
    ["lease-timeout: unavailable", "timeout"],
    ["Insufficient QA pool capacity for app-user", "error"],
  ])("ends the wait when the pool rejects it: %s", async (text, reason) => {
    const f = setup({
      flow: { lease: "app-user" },
      deps: {
        leases: {
          acquire: async () => {
            throw new Error(text);
          },
          release: async () => {},
        },
        // A secret equal to the reason must not make the event invalid.
        secrets: [reason],
      },
    });
    await runFlow(f.plan, f.deps);
    const ended = events(f.store, "run-1").filter((event) => event.kind === "lease_failed");
    expect(ended).toMatchObject([{ reason }]);
    expect(JSON.stringify(ended)).not.toContain("unavailable");
  });

  it("ends the wait as canceled when the run is canceled", async () => {
    const controller = new AbortController();
    const f = setup({
      flow: { lease: "app-user" },
      deps: {
        leases: {
          acquire: (_spec, signal) =>
            new Promise<Lease>((_resolve, reject) => {
              signal!.addEventListener("abort", () => reject(signal!.reason as Error));
              setTimeout(() => controller.abort(), 0);
            }),
          release: async () => {},
        },
      },
    });
    const result = await runFlow(f.plan, f.deps, controller.signal);
    expect(result.verdict).toBe("canceled");
    expect(events(f.store, "run-1").find((event) => event.kind === "lease_failed")).toMatchObject({
      reason: "canceled",
    });
  });

  it("records lease-timeout as an error without retry or starting setup", async () => {
    const f = setup({
      deps: {
        leases: {
          acquire: async () => {
            throw new Error("lease-timeout: unavailable");
          },
          release: async () => {},
        },
      },
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].reason).toContain("lease-timeout");
    expect(f.hooks.calls).toHaveLength(0);
  });

  it.each([undefined, { minutes: 1 }])(
    "keeps lease expiry separate from budget exhaustion (budget: %j)",
    async (budget) => {
      const release = vi.fn(async () => {});
      const f = setup({
        flow: { budget },
        turns: [tool],
        onToolCall: hang,
        deps: {
          leases: {
            acquire: async (spec) => ({
              id: "lease-expiring",
              runId: spec.runId,
              actor: spec.actor,
              resources: {},
              expiresAt: 20,
            }),
            release,
          },
        },
      });
      const result = await runFlow(f.plan, f.deps);
      expect(result.verdict).toBe("error");
      expect(result.runs).toHaveLength(1);
      expect(result.runs[0].reason).toContain("lease-expired");
      expect(result.runs[0]).toMatchObject({ infrastructureFailure: "lease-expired" });
      expect(result.runs[0]).not.toHaveProperty("errorReason");
      expect(f.store.getRun(result.runId)?.result).toMatchObject({ verdict: "error" });
      expect(f.store.getRun(result.runId)?.result).not.toHaveProperty("errorReason");
      expect(f.executor.handles[0]?.disposeCount).toBe(1);
      expect(f.hooks.calls.map((call) => call.context.phase)).toEqual(["setup"]);
      expect(f.runtime.sessions.every((session) => session.closed)).toBe(true);
      expect(release).toHaveBeenCalledOnce();
    }
  );

  it.each([true, false])(
    "preserves stage cleanup after a fenced release (stale: %s)",
    async (stale) => {
      const release = vi.fn(async () => {
        throw stale ? new StaleLeaseError() : new Error("Lease database unavailable");
      });
      const f = setup({
        deps: {
          leases: {
            acquire: async (spec) => ({
              id: "expired",
              runId: spec.runId,
              actor: spec.actor,
              resources: {},
            }),
            release,
          },
        },
      });
      const result = await runFlow(f.plan, f.deps);
      expect(release).toHaveBeenCalledOnce();
      expect(result.runs[0].cleanupErrors).toEqual(
        stale ? [] : [{ action: "release_leases", message: "Lease database unavailable" }]
      );
      expect(f.executor.handles[0].disposed).toBe(true);
    }
  );

  it("cancels a running teardown at lease expiry before returning resources", async () => {
    let stopped = false;
    const release = vi.fn(async () => {
      expect(stopped).toBe(true);
    });
    const f = setup({
      deps: {
        hooks: {
          run: async (_call, context, signal) => {
            if (context.phase === "setup") return {};
            await new Promise<void>((_resolve, reject) => {
              const stop = () => {
                stopped = true;
                reject(signal?.reason);
              };
              if (signal?.aborted) stop();
              else signal?.addEventListener("abort", stop, { once: true });
            });
            return {};
          },
        },
        leases: {
          acquire: async (spec) => ({
            id: "lease-expiring",
            runId: spec.runId,
            actor: spec.actor,
            resources: {},
            expiresAt: 30,
          }),
          release,
        },
      },
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(result.runs).toHaveLength(1);
    expect(stopped).toBe(true);
    expect(release).toHaveBeenCalledOnce();
    expect(f.executor.handles[0].disposed).toBe(true);
  });

  it("uses a fresh marker for a retry", async () => {
    const f = setup({ expects: [[miss], [pass, pass]] });
    await runFlow(f.plan, f.deps);
    const first = events(f.store, "run-1").find((event) => event.kind === "run_phase");
    const second = events(f.store, "run-2").find((event) => event.kind === "run_phase");
    expect(first?.kind === "run_phase" && first.marker).not.toBe(
      second?.kind === "run_phase" && second.marker
    );
  });
});

it.each<JsonObject>([{ chatId: "-10" }, {}])(
  "opens a Telegram rendered view with private lease credentials and records it with pages (%j)",
  async (group) => {
    const f = setup({
      flow: {
        actors: { visitor: { views: ["tg", "web"], lease: "qa-1" } },
        views: {
          tg: { surface: "telegram", chat: "@sample_staging_bot" },
          web: { surface: "web" },
        },
      },
      deps: {
        leases: {
          acquire: async (spec) => ({
            id: "lease",
            runId: spec.runId,
            actor: spec.actor,
            resources: {
              "qa-1": {
                username: "qa_bot",
                token: "private-telegram-token",
                ...group,
                email: "qa@example.test",
              },
            },
          }),
          release: async () => {},
        },
      },
    });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(f.stages[0].openRequests[0]).toMatchObject({
      view: "tg",
      template: "telegram",
      telegram: { token: "private-telegram-token", chatId: "@sample_staging_bot" },
    });
    expect(JSON.stringify(f.runtime.starts)).not.toContain("private-telegram-token");
    expect(JSON.stringify(f.store.getRun("run-1"))).not.toContain("private-telegram-token");
  }
);

it("opens shared Telegram view names with each actor's own named bot lease", async () => {
  const f = lanes(
    [
      { id: "a", actor: "alice", do: "Ask" },
      { id: "b", actor: "bob", do: "Ask" },
    ],
    { alice: [done], bob: [done] },
    undefined,
    {
      flow: {
        actors: {
          alice: { views: ["tg"], lease: "alice-account" },
          bob: { views: ["tg"], lease: "bob-account" },
        },
        views: { tg: { surface: "telegram" } },
      },
      deps: {
        leases: {
          acquire: async (spec) => ({
            id: "combined",
            runId: spec.runId,
            actor: spec.actor,
            resources: {
              "alice-account": { username: "qa_bot", token: "alice-private-token", chatId: -10 },
              "bob-account": { username: "qa_bot", token: "bob-private-token", chatId: -20 },
            },
          }),
          release: async () => {},
        },
      },
    }
  );
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(f.stages[0].openRequests).toMatchObject([
    { actor: "alice", view: "alice.tg", telegram: { token: "alice-private-token", chatId: -10 } },
    { actor: "bob", view: "bob.tg", telegram: { token: "bob-private-token", chatId: -20 } },
  ]);
  expect(JSON.stringify(f.store.getRun("run-1"))).not.toContain("private-token");
});

it("opens and records a Discord source alongside its owned web destination", async () => {
  const f = setup({
    flow: {
      actors: { visitor: { views: ["chat", "web"] } },
      views: {
        chat: { surface: "discord", chat: "456" },
        web: { surface: "web", start: "/" },
      },
      setup: [],
      teardown: [],
      steps: [
        {
          do: "Read with discord_read",
          expect: [{ "discord.message": { contains: "marker", embed_title: "Recovered" } }],
        },
      ],
    },
    turns: [done],
    expects: [[pass]],
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(f.stages[0]!.openRequests).toEqual([
    {
      actor: "visitor",
      view: "chat",
      type: "rendered",
      template: "chat",
      source: { surface: "discord", channel: "456" },
    },
    { actor: "visitor", view: "web", type: "page", url: "https://staging.example.test/" },
  ]);
});

it("resolves each lane's leased channel and namespaces shared Discord views", async () => {
  const f = setup({
    flow: {
      actors: {
        alice: { views: ["chat"], lease: "discord-channel" },
        bob: { views: ["chat"], lease: "discord-channel" },
      },
      views: { chat: { surface: "discord", chat: "{{lease.discord.channel}}" } },
      steps: [
        { actor: "alice", expect: [{ "discord.message": { contains: "marker" } }] },
        { actor: "bob", wait_for: { "discord.message": { contains: "marker" } } },
      ],
    },
    deps: {
      leases: {
        acquire: async (spec) => ({
          id: "channels",
          runId: spec.runId,
          actor: spec.actor,
          resources: {},
          allocations: [
            {
              actor: "alice",
              kind: "discord-channel",
              resource: "alice-channel",
              value: { channelId: "456" },
            },
            {
              actor: "bob",
              kind: "discord-channel",
              resource: "bob-channel",
              value: { channelId: "789" },
            },
          ],
        }),
        release: async () => {},
      },
    },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(f.stages[0]!.openRequests).toEqual([
    {
      actor: "alice",
      view: "alice.chat",
      type: "rendered",
      template: "chat",
      source: { surface: "discord", channel: "456" },
    },
    {
      actor: "bob",
      view: "bob.chat",
      type: "rendered",
      template: "chat",
      source: { surface: "discord", channel: "789" },
    },
  ]);
  expect(
    f.stages[0]!.expectRequests.map((request) => [
      request.actor,
      request.view,
      request.condition.view,
    ]).sort(([left], [right]) => String(left).localeCompare(String(right)))
  ).toEqual([
    ["alice", "alice.chat", "alice.chat"],
    ["bob", "bob.chat", "bob.chat"],
  ]);
});

it("persists hook progress in sequence before a teardown failure and still cleans up", async () => {
  const hooks = new FakeHooks(async (_call, context) => {
    if (context.phase !== "teardown") return;
    context.progress?.({
      hook: "telegram.restore-binding",
      stage: "verify-baseline",
      status: "waiting",
      details: { pendingAck: ["notify"], chatBaseline: true, notifyBaseline: false },
    });
    context.progress?.({
      hook: "telegram.restore-binding",
      stage: "verify-baseline",
      status: "failed",
      details: { reason: "aborted" },
    });
    throw new Error(
      "Hook timed out: telegram.restore-binding: verify-baseline; pending_ack=notify"
    );
  });
  const f = setup({ deps: { hooks } });
  const result = await runFlow(f.plan, f.deps);
  expect(result.verdict).toBe("error");
  const actions = kinds(f.store, "run-1", "action").filter((event) => event.by === "hook");
  expect(actions).toMatchObject([
    {
      tool: "telegram.restore-binding",
      args: { phase: "teardown", stage: "verify-baseline" },
      data: { status: "waiting", pendingAck: ["notify"] },
      ok: true,
    },
    { data: { status: "failed", reason: "aborted" }, ok: false },
  ]);
  expect(kinds(f.store, "run-1", "run_finished")).toMatchObject([
    { verdict: "error", reason: expect.stringContaining("pending_ack=notify") },
  ]);
  expect(f.leases.released).toHaveLength(1);
  expect(f.executor.handles[0]!.disposed).toBe(true);
});

describe("together arm/fire", () => {
  it("keeps counted lanes, personas and invariants working alongside a together barrier", async () => {
    const f = lanes(
      [
        { id: "send", together: ["alice", "bob"], do: "Send" },
        { id: "read", actor: "observer", after: "send", do: "Read" },
      ],
      {
        alice: [call("arm")],
        bob: [call("arm")],
        "observer-1": [call("step_done")],
        "observer-2": [call("step_done")],
      },
      async (actor, call) => {
        if (call.tool === "arm")
          f.stages[0].append({
            kind: "armed",
            by: "agent",
            actor,
            step: `send/${actor}`,
            barrier: "send",
            tool: "web_click",
          });
        else expect(f.stages[0].fireRequests).toHaveLength(1);
        return act(f, actor, call.tool);
      },
      {
        flow: {
          actors: {
            alice: { views: ["web"] },
            bob: { views: ["web"] },
            observer: { count: 2, persona: "impatient", views: ["web"] },
          },
          expect_always: [{ "web.no_console_errors": {} }],
        },
        expects: [[pass, pass, pass, pass]],
        deps: { retries: 0 },
      }
    );
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(f.stages[0].expectRequests.map((request) => request.actor).sort()).toEqual([
      "alice",
      "bob",
      "observer-1",
      "observer-2",
    ]);
    for (const actor of ["observer-1", "observer-2"]) {
      expect(f.runtime.runtimes.get(actor)?.starts).toEqual([
        expect.objectContaining({ actor, system: expect.stringContaining("會連按按鈕。") }),
      ]);
    }
  });
  it("reports a participant deadline during fire as timeout with execution uncertainty", async () => {
    let stubbed = false;
    const f = lanes(
      [{ id: "send", together: ["alice", "bob"], do: "Send", within: "1s" }],
      { alice: [call("arm")], bob: [call("arm")] },
      async (actor, call) => {
        if (!stubbed) {
          stubbed = true;
          vi.spyOn(f.stages[0], "fire").mockImplementation((_request, signal) => {
            expect(signal).toBeDefined();
            return new Promise((_, reject) => {
              signal!.addEventListener("abort", () => reject(new Error("Request aborted")), {
                once: true,
              });
              // Expire Alice while both lanes await the in-flight HTTP response.
              void vi.advanceTimersByTimeAsync(1_000);
            });
          });
        }
        f.stages[0].append({
          kind: "armed",
          by: "agent",
          actor,
          step: `send/${actor}`,
          barrier: "send",
          tool: "web_click",
        });
        return act(f, actor, call.tool);
      },
      { deps: { retries: 0 } }
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const result = await runFlow(f.plan, f.deps);
      expect(result.verdict).toBe("error");
      expect(result.runs[0].reason).toContain(
        "Together send exceeded 1000ms during fire (step send/alice); actions may already have executed"
      );
      const failed = events(f.store, "run-1").filter(
        (event) => event.kind === "step_finished" && event.status === "failed"
      );
      expect(failed.length).toBeGreaterThan(0);
      for (const event of failed)
        expect(event).toMatchObject({
          reason: expect.stringContaining("timeout: Together send"),
        });
    } finally {
      vi.useRealTimers();
    }
  });
  it("never fires Alice's armed command when Bob reports a blocked step", async () => {
    let aliceArmed!: () => void;
    const armed = new Promise<void>((resolve) => (aliceArmed = resolve));
    const f = lanes(
      [{ id: "send", together: ["alice", "bob"], do: "Send" }],
      {
        alice: [call("arm")],
        bob: [
          [
            {
              kind: "tool_call",
              id: "blocked",
              tool: "step_blocked",
              args: { reason: "Send button missing" },
            },
            { kind: "turn_end", reason: "blocked", message: "Send button missing" },
          ],
        ],
      },
      async (actor, call) => {
        if (actor === "alice") {
          f.stages[0].append({
            kind: "armed",
            by: "agent",
            actor,
            step: "send/alice",
            barrier: "send",
            tool: "web_click",
          });
          aliceArmed();
        } else await armed;
        return act(f, actor, call.tool, call.args);
      },
      { deps: { retries: 0 } }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.runs[0].reason).toBe("Step send/bob failed with blocked: Send button missing");
    expect(f.stages[0].fireRequests).toHaveLength(0);
    expect(kinds(f.store, "run-1", "together_fired")).toHaveLength(0);
    expect(f.runtime.sessions.every((session) => session.closed)).toBe(true);
  });
  it("names all together participants in deadlock diagnostics for barrier dependencies", async () => {
    const f = lanes(
      [
        { id: "send", together: ["alice", "bob"], wait_for: "charlie.ready", do: "Send" },
        { id: "read", actor: "charlie", after: "send", do: "Read" },
      ],
      {},
      undefined,
      {
        flow: { actors: { alice: {}, bob: {}, charlie: {} } },
        deps: { retries: 0 },
      }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.runs[0].reason).toContain("step send (together: alice, bob)");
    expect(result.runs[0].reason).not.toContain("unknown actor");
    expect(f.stages[0].fireRequests).toHaveLength(0);
  });
  it.each([
    { skew: 101, ok: true, verdict: "passed" },
    { skew: 0, ok: false, verdict: "error" },
  ])("reports $verdict for action success=$ok and skew=$skew", async ({ skew, ok, verdict }) => {
    let stubbed = false;
    const f = lanes(
      [
        { id: "send", together: ["alice", "bob"], do: "Send" },
        { id: "read", actor: "alice", do: "Read", expect: [{ "web.visible": { text: "Sent" } }] },
      ],
      { alice: [call("arm"), call("step_done")], bob: [call("arm")] },
      async (actor, call) => {
        if (!stubbed) {
          stubbed = true;
          vi.spyOn(f.stages[0], "fire").mockResolvedValue({
            barrier: "send",
            actions: [
              { actor: "alice", step: "send/alice", tool: "web_click", startedAt: 0, ok },
              { actor: "bob", step: "send/bob", tool: "web_click", startedAt: skew, ok: true },
            ],
            maxSkewMs: skew,
          });
        }
        if (call.tool === "arm")
          f.stages[0].append({
            kind: "armed",
            by: "agent",
            actor,
            step: `send/${actor}`,
            barrier: "send",
            tool: "web_click",
          });
        return act(f, actor, call.tool);
      },
      { deps: { retries: 0 } }
    );
    expect((await runFlow(f.plan, f.deps)).verdict).toBe(verdict);
    expect(f.stages[0].fire).toHaveBeenCalledTimes(1);
    expect(kinds(f.store, "run-1", "together_warning")).toHaveLength(skew > 100 ? 1 : 0);
    expect(f.stages[0].expectRequests).toHaveLength(ok ? 1 : 0);
  });
  it("waits for every arm and turn, fires once, then releases dependent steps", async () => {
    const f = lanes(
      [
        { id: "send", together: ["alice", "bob"], do: { alice: "Send A", bob: "Send B" } },
        { id: "read", actor: "alice", after: "send", do: "Read" },
      ],
      { alice: [call("arm"), call("step_done")], bob: [call("arm")] },
      async (actor, call) => {
        if (call.tool === "arm") {
          if (actor === "bob") await new Promise((resolve) => setTimeout(resolve, 30));
          expect(f.stages[0].fireRequests).toHaveLength(0);
          f.stages[0].append({
            kind: "armed",
            by: "agent",
            actor,
            step: `send/${actor}`,
            barrier: "send",
            tool: "web_click",
          });
        } else expect(f.stages[0].fireRequests).toHaveLength(1);
        return act(f, actor, call.tool);
      }
    );
    expect(await runFlow(f.plan, f.deps)).toMatchObject({ verdict: "passed" });
    expect(f.stages[0].fireRequests).toEqual([{ barrier: "send", actors: ["alice", "bob"] }]);
    expect(
      events(f.store, "run-1").filter((event) => event.kind === "together_fired")
    ).toHaveLength(1);
    expect(f.runtime.sessions[0].instructions[0]).toContain("arm({tool:");
  });
  it("times out with missing actor names and never fires a partial batch", async () => {
    const f = lanes(
      [{ id: "send", together: ["alice", "bob"], do: "Send", within: "80ms" }],
      { alice: [call("arm")], bob: [call("step_done")] },
      async (actor, call) => {
        if (call.tool === "arm")
          f.stages[0].append({
            kind: "armed",
            by: "agent",
            actor,
            step: `send/${actor}`,
            barrier: "send",
            tool: "web_click",
          });
        return act(f, actor, call.tool);
      },
      { deps: { retries: 0 } }
    );
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("error");
    expect(
      events(f.store, "run-1").find(
        (event) => event.kind === "step_finished" && event.status === "failed"
      )
    ).toMatchObject({ reason: expect.stringContaining("missing armed actors: bob") });
    expect(f.stages[0].fireRequests).toHaveLength(0);
  });
});

it("acquires three actor allocations and starts independent views and sessions for count 3", async () => {
  const f = setup({
    flow: {
      actors: { member: { count: 3, lease: "app-user", views: ["web"] } },
      steps: [{ id: "read", do: "Read" }],
    },
    deps: { retries: 0 },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(f.leases.acquired[0].requests).toEqual(
    [1, 2, 3].map((i) => ({ actor: `member-${i}`, kind: "app-user" }))
  );
  expect(f.runtime.starts.map((s) => s.actor).sort()).toEqual(["member-1", "member-2", "member-3"]);
  expect(f.stages[0].openRequests.map((v) => v.view).sort()).toEqual([
    "member-1.web",
    "member-2.web",
    "member-3.web",
  ]);
});
it("reports an expect_always failure after step three and checks it without local expects", async () => {
  const f = setup({
    flow: {
      steps: [1, 2, 3].map((i) => ({ id: `s${i}`, do: "Read" })),
      expect_always: [{ "web.no_console_errors": {} }],
    },
    turns: [done, done, done],
    expects: [[pass, pass, miss]],
    deps: { retries: 0 },
  });
  const result = await runFlow(f.plan, f.deps);
  expect(result.verdict).toBe("failed");
  expect(result.runs[0].reason).toContain("Step s3");
  expect(f.stages[0].expectRequests.map((r) => r.step)).toEqual(["s1", "s2", "s3"]);
  expect(kinds(f.store, result.runId, "expect_result").at(-1)).toMatchObject({
    step: "s3",
    result: { passed: false },
  });
});
it("checks expect_always on every matching view even when the local expectation fails", async () => {
  const f = setup({
    flow: {
      actors: { visitor: { views: ["web", "other"] } },
      views: { web: { surface: "web" }, other: { surface: "web" } },
      steps: [
        {
          id: "read",
          do: "Read",
          expect: [
            { "web.visible": { view: "web", text: "Hello" } },
            { "web.url": { view: "web", matches: "/skipped" } },
          ],
        },
      ],
      expect_always: [{ "web.no_console_errors": {} }],
    },
    expects: [[miss, pass, pass]],
    deps: { retries: 0 },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("failed");
  expect(
    f.stages[0].expectRequests.map((request) => [request.condition.type, request.view])
  ).toEqual([
    ["web.visible", "web"],
    ["web.no_console_errors", "web"],
    ["web.no_console_errors", "other"],
  ]);
});

it("stops local expectations at the first failure without expect_always", async () => {
  const f = setup({
    flow: {
      steps: [
        {
          id: "check",
          expect: [{ "web.visible": { text: "Hello" } }, { "web.url": { matches: "/skipped" } }],
        },
      ],
    },
    expects: [[miss]],
    deps: { retries: 0 },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("failed");
  expect(f.stages[0].expectRequests).toHaveLength(1);
});

it("preserves the first failure when a later invariant throws and records remaining invariants", async () => {
  const f = setup({
    flow: {
      steps: [{ id: "check", expect: [{ "web.visible": { text: "Hello" } }] }],
      expect_always: [{ "web.url": { matches: "/throws" } }, { "web.no_console_errors": {} }],
    },
    expects: [[miss, pass]],
    deps: { retries: 0 },
  });
  const connect = f.deps.connectStage;
  f.deps.connectStage = (handle) => {
    const stage = connect(handle);
    const check = stage.expect.bind(stage);
    stage.expect = async (request, signal) => {
      if (request.condition.type === "web.url") throw new Error("Invariant unavailable");
      return check(request, signal);
    };
    return stage;
  };
  const result = await runFlow(f.plan, f.deps);
  expect(result.verdict).toBe("failed");
  expect(result.runs[0].reason).toContain(miss.reason);
  expect(
    kinds(f.store, result.runId, "expect_result").flatMap((event) =>
      event.kind === "expect_result" ? [event.condition.type] : []
    )
  ).toEqual(["web.visible", "web.no_console_errors"]);
});

it("preserves a failed invariant when the next invariant throws", async () => {
  const f = setup({
    flow: {
      steps: [{ id: "check", do: "Read" }],
      expect_always: [{ "web.no_console_errors": {} }, { "web.url": { matches: "/throws" } }],
    },
    expects: [[miss]],
    deps: { retries: 0 },
  });
  const result = await runFlow(f.plan, f.deps);
  expect(result.verdict).toBe("failed");
  expect(result.runs[0].reason).toContain(miss.reason);
});

it("preserves local failure when resolving an invariant variable throws", async () => {
  const f = setup({
    flow: {
      steps: [{ id: "check", expect: [{ "web.visible": { text: "Hello" } }] }],
      expect_always: [{ "web.url": { matches: "{{vars.missing}}" } }],
    },
    expects: [[miss]],
    deps: { retries: 0 },
  });
  const result = await runFlow(f.plan, f.deps);
  expect(result.verdict).toBe("failed");
  expect(result.runs[0].reason).toContain(miss.reason);
});

it("reports an invariant exception as an error when no expectation has failed", async () => {
  const f = setup({
    flow: {
      steps: [{ id: "check", do: "Read" }],
      expect_always: [{ "web.no_console_errors": {} }],
    },
    expects: [[]],
    deps: { retries: 0 },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("error");
});

it("skips unmatched view invariants but checks system invariants in lanes without views", async () => {
  const f = setup({
    flow: {
      actors: { reader: { views: ["web"] }, worker: { views: [] } },
      views: { web: { surface: "web" } },
      steps: [
        { id: "read", actor: "reader", do: "Read" },
        { id: "work", actor: "worker", after: "read", do: "Work" },
      ],
      expect_always: [
        { "web.no_console_errors": {} },
        { "http.status": { url: "https://example.test", equals: 200 } },
      ],
    },
    expects: [[pass, pass, pass]],
    deps: { retries: 0 },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(f.stages[0].expectRequests.map((r) => [r.actor, r.condition.type])).toEqual([
    ["reader", "web.no_console_errors"],
    ["reader", "http.status"],
    ["worker", "http.status"],
  ]);
});

it.each([{ views: ["other"] }, { views: [] }])(
  "checks explicitly bound invariants only in lanes owning the view ($views)",
  async ({ views }) => {
    const f = setup({
      flow: {
        actors: { reader: { views: ["web"] }, worker: { views } },
        views: { web: { surface: "web" }, other: { surface: "web" } },
        steps: [
          { id: "read", actor: "reader", do: "Read" },
          { id: "work", actor: "worker", after: "read", do: "Work" },
        ],
        expect_always: [
          { "web.no_console_errors": { view: "web" } },
          { "http.status": { url: "https://example.test", equals: 200 } },
        ],
      },
      expects: [[pass, pass, pass, pass]],
      deps: { retries: 0 },
    });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(f.stages[0].expectRequests.map((r) => [r.actor, r.condition.type])).toEqual([
      ["reader", "web.no_console_errors"],
      ["reader", "http.status"],
      ["worker", "http.status"],
    ]);
  }
);

it("skips web invariants for email-only lanes", async () => {
  const f = setup({
    flow: {
      actors: { reader: { views: ["web"] }, mailer: { views: ["mail"], lease: "email-inbox" } },
      views: { web: { surface: "web" }, mail: { surface: "email" } },
      steps: [
        { id: "read", actor: "reader", do: "Read" },
        { id: "mail", actor: "mailer", after: "read", do: "Read mail" },
      ],
      expect_always: [{ "web.no_console_errors": {} }],
    },
    expects: [[pass]],
    deps: {
      retries: 0,
      leases: {
        acquire: async (spec) => ({
          id: "mail-lease",
          runId: spec.runId,
          actor: spec.actor,
          resources: {},
          allocations: [
            {
              actor: "mailer",
              kind: "email-inbox",
              resource: "mail",
              value: { address: "qa@example.test" },
            },
          ],
        }),
        release: async () => {},
      },
    },
  });
  expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
  expect(f.stages[0].expectRequests.map((r) => r.actor)).toEqual(["reader"]);
});

describe("passed step replay cache", () => {
  function cache() {
    return {
      append: vi.fn(async (entry: import("./replay-cache").ReplayCacheDraft) => ({
        ...entry,
        version: 1,
      })),
      latest: vi.fn(),
      history: vi.fn(),
    };
  }
  function warm(
    f: Fixture,
    replayCache: ReturnType<typeof cache>,
    response: import("./protocol").ReplayResponse = { ok: true },
    commands: import("./replay-cache").ReplayCommand[] = [
      { tool: "web_reload", args: { view: "web" } },
    ]
  ) {
    replayCache.latest.mockImplementation(async (key) => {
      const step = f.plan.lanes
        .flatMap((lane) => lane.steps)
        .find((step) => step.stepHash === key.stepHash)!;
      return {
        schemaVersion: 1,
        key,
        runId: "source-run",
        step: step.id,
        createdAt: 0,
        version: 1,
        commands,
        postconditions: step.expect,
      };
    });
    const replay = vi.fn(async () => response);
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) => Object.assign(connect(handle), { replay });
    return replay;
  }
  it.each(["completed", "failed", "incomplete"] as const)(
    "waits for reviewer %s before allowing any cache write",
    async (mode) => {
      const replayCache = cache();
      let writesBeforeReview = -1;
      const evaluate = vi.fn(async () => {
        writesBeforeReview = replayCache.append.mock.calls.length;
        return {
          status: mode === "incomplete" ? ("incomplete" as const) : ("completed" as const),
          reason: "Current observation",
          findings: [],
          checks:
            mode === "failed"
              ? [
                  {
                    item: "wait" as const,
                    actor: "visitor",
                    step: "open",
                    status: "fail" as const,
                    reason: "Still loading",
                    eventSeqs: [1],
                    shots: [],
                  },
                ]
              : [],
        };
      });
      const f = setup({ deps: { replayCache, reviewer: { evaluate }, retries: 0 } });
      const result = await runFlow(f.plan, f.deps);
      expect(result.verdict).toBe(
        mode === "completed" ? "passed" : mode === "failed" ? "failed" : "inconclusive"
      );
      expect(evaluate).toHaveBeenCalledOnce();
      expect(writesBeforeReview).toBe(0);
      expect(replayCache.append).toHaveBeenCalledTimes(mode === "completed" ? 2 : 0);
    }
  );
  it("reviews fresh replay evidence without another actor or cache write", async () => {
    const replayCache = cache();
    const evaluate = vi.fn(async (evidence: import("./protocol").ReviewEvidence) => {
      expect(evidence.steps.every((s) => s.evidence.method === "replay")).toBe(true);
      return { status: "completed" as const, reason: "Observed", checks: [], findings: [] };
    });
    const f = setup({ deps: { replayCache, reviewer: { evaluate }, retries: 0 } });
    warm(f, replayCache);
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(evaluate).toHaveBeenCalledOnce();
    expect(f.runtime.starts).toHaveLength(0);
    expect(replayCache.append).not.toHaveBeenCalled();
  });
  it("skips actors on a cache hit, checks current expectations, and preserves the source cache", async () => {
    const replayCache = cache();
    const f = setup({ deps: { replayCache, retries: 0 } });
    const replay = warm(f, replayCache);
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(f.runtime.starts).toHaveLength(0);
    expect(replay).toHaveBeenCalledTimes(2);
    expect(f.stages[0].expectRequests).toHaveLength(2);
    expect(replayCache.append).not.toHaveBeenCalled();
  });
  it("runs an independent judge again on a successful replay", async () => {
    const replayCache = cache();
    const evaluate = vi.fn(async () => ({
      verdict: "failed" as const,
      reason: "Current summary omits the affected service",
      evidence: {},
    }));
    const f = setup({
      flow: {
        steps: [
          {
            id: "open",
            do: "Open",
            expect: [{ "web.images_loaded": {} }],
            judge: "Summary names DB timeout and service",
          },
        ],
      },
      deps: { replayCache, retries: 0, judge: { evaluate } },
    });
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      Object.assign(connect(handle), {
        captureEvidence: async () => ({
          views: [
            {
              view: "visitor.web",
              text: "Summary omits the service",
              truncated: false,
              unavailable: false,
            },
          ],
        }),
      });
    const replay = warm(f, replayCache);
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("failed");
    expect(f.runtime.starts).toHaveLength(0);
    expect(replay).toHaveBeenCalledOnce();
    expect(evaluate).toHaveBeenCalledWith(
      "Summary names DB timeout and service",
      expect.objectContaining({ method: "replay" }),
      expect.any(AbortSignal),
      expect.any(Function)
    );
    expect(replayCache.append).not.toHaveBeenCalled();
  });
  it.each(["passed", "failed", "inconclusive"] as const)(
    "only writes a healed review version after the independent judge passes (%s)",
    async (verdict) => {
      const replayCache = { ...cache(), pending: vi.fn(async () => []) };
      const evaluate = vi.fn(async () => ({
        verdict,
        reason: "Independent judgement",
        evidence: {},
      }));
      const f = setup({
        flow: {
          tier: "T1",
          steps: [
            {
              id: "open",
              do: "Click the renamed button",
              expect: [{ "web.images_loaded": {} }],
              judge: "Summary names the affected service",
            },
          ],
        },
        turns: [
          [
            { kind: "tool_call", id: "click", tool: "web_click", args: { view: "web", ref: "e1" } },
            { kind: "turn_end", reason: "done" },
          ],
        ],
        deps: { replayCache, retries: 0, judge: { evaluate } },
        onToolCall: async (call) => {
          f.stages[0].append({
            kind: "action",
            by: "agent",
            actor: "visitor",
            step: "open",
            tool: call.tool,
            args: call.args,
            target: { layer: "semantic", role: "button", name: "Log in" },
            ok: true,
            ms: 1,
          });
          return { ok: true, data: {}, ms: 1 };
        },
      });
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async () => ({
            views: [
              {
                view: "visitor.web",
                text: "Affected service: payments",
                truncated: false,
                unavailable: false,
              },
            ],
          }),
        });
      warm(f, replayCache, {
        ok: false,
        commandIndex: 0,
        retrySafe: true,
        completed: [],
        reason: "Changed button",
      });
      const result = await runFlow(f.plan, f.deps);
      expect(result.verdict).toBe(verdict);
      expect(evaluate).toHaveBeenCalledExactlyOnceWith(
        "Summary names the affected service",
        expect.objectContaining({ method: "agent", incomplete: false }),
        expect.any(AbortSignal),
        expect.any(Function)
      );
      if (verdict === "passed") {
        expect(replayCache.append).toHaveBeenCalledOnce();
        expect(replayCache.append.mock.calls[0][0]).toMatchObject({
          approval: "pending",
          healing: { sourceVersion: 1, mode: "review" },
        });
      } else expect(replayCache.append).not.toHaveBeenCalled();
      expect(kinds(f.store, "run-1", "heal_result")).toMatchObject([
        { outcome: "passed", cache: verdict === "passed" ? "pending" : "unavailable" },
      ]);
    }
  );
  it("fails without starting an agent when healing is off", async () => {
    const replayCache = cache();
    const f = setup({ flow: { heal: "off" }, deps: { replayCache, retries: 0 } });
    warm(f, replayCache, { ok: false, commandIndex: 0, reason: "Changed button" });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("error");
    expect(f.runtime.starts).toHaveLength(0);
    expect(replayCache.append).not.toHaveBeenCalled();
  });
  it.each(["on", "off"] as const)(
    "warns on every pending run and suspends replay (%s)",
    async (replayMode) => {
      const replayCache = { ...cache(), pending: vi.fn(async () => [{ version: 2 }]) };
      const f = setup({
        flow: { tier: "T1" },
        deps: {
          replayCache: replayCache as unknown as import("./replay-cache").ReplayCache,
          retries: 0,
          replay: replayMode === "off" ? "off" : undefined,
        },
      });
      const replay = warm(f, replayCache);
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(replay).not.toHaveBeenCalled();
      expect(replayCache.latest).not.toHaveBeenCalled();
      expect(kinds(f.store, "run-1", "cache_warning")).toMatchObject([
        { step: "open", message: expect.stringContaining("pending review") },
        { step: "read", message: expect.stringContaining("pending review") },
      ]);
      expect(f.runtime.starts).toHaveLength(1);
      expect(replayCache.append).not.toHaveBeenCalled();
    }
  );
  it.each(["T1", "T2", "T3", "T4"] as const)(
    "forces %s postcondition healing into review and retains completed mutations",
    async (tier) => {
      const replayCache = { ...cache(), pending: vi.fn(async () => []) };
      const f = setup({
        flow: {
          tier,
          steps: [
            { id: "open", do: "Click the renamed button", expect: [{ "web.images_loaded": {} }] },
          ],
        },
        turns: [
          [
            { kind: "tool_call", id: "click", tool: "web_click", args: { view: "web", ref: "e1" } },
            { kind: "usage", inputTokens: 7, outputTokens: 2, costUsd: 0.0001 },
            { kind: "turn_end", reason: "done" },
          ],
        ],
        deps: {
          replayCache,
          billing: "subscription",
          healBilling: "metered",
          retries: 0,
          healModel: "fake-cheap-model",
          healModelAccess: "env",
          principalId: "fake-healer",
        },
        onToolCall: async (call) => {
          f.stages[0].append({
            kind: "action",
            by: "agent",
            actor: "visitor",
            step: "open",
            tool: call.tool,
            args: call.args,
            target: { layer: "semantic", role: "button", name: "Log in" },
            ok: true,
            ms: 1,
          });
          return { ok: true, data: {}, ms: 1 };
        },
      });
      const normal = vi.fn(async () => {
        throw new Error("Must use healing runtime");
      });
      f.deps.healRuntime = f.runtime;
      f.deps.runtime = { id: "unused", start: normal };
      const completed = [{ tool: "web_reload" as const, args: { view: "web" } }];
      warm(f, replayCache, {
        ok: false,
        commandIndex: 1,
        reason: "Changed button",
        retrySafe: true,
        completed,
      });
      const result = await runFlow(f.plan, f.deps);
      expect(result.verdict).toBe("passed");
      expect(result.runs[0].usage?.costUsd).toBe(0.0001);
      expect(kinds(f.store, "run-1", "usage")).toMatchObject([
        { source: "heal", billing: "metered", costUsd: 0.0001 },
      ]);
      expect(normal).not.toHaveBeenCalled();
      expect(f.runtime.starts[0]).toMatchObject({ model: "fake-cheap-model" });
      expect(replayCache.append.mock.calls[0][0]).toMatchObject({
        healedBy: "fake-healer",
        healing: { sourceVersion: 1, mode: "review" },
        approval: "pending",
        commands: [
          completed[0],
          {
            tool: "web_click",
            args: { view: "web" },
            target: { layer: "semantic", role: "button", name: "Log in" },
          },
        ],
      });
      expect(kinds(f.store, "run-1", "heal_result")).toMatchObject([
        {
          outcome: "passed",
          cache: "pending",
          runtime: f.runtime.id,
          model: "fake-cheap-model",
          modelAccess: "env",
        },
      ]);
      expect(
        kinds(f.store, "run-1", "step_phase").some(
          (event) => event.kind === "step_phase" && event.phase === "healing"
        )
      ).toBe(true);
    }
  );
  it.each([false, true])(
    "gates mid-command healing only when completed actions overlap (%s)",
    async (overlap) => {
      const replayCache = { ...cache(), pending: vi.fn(async () => []) };
      const f = setup({
        flow: {
          tier: "T2",
          steps: [
            { id: "open", do: "Click the renamed button", expect: [{ "web.images_loaded": {} }] },
          ],
        },
        turns: [
          [
            ...(overlap
              ? [
                  {
                    kind: "tool_call" as const,
                    id: "reload",
                    tool: "web_reload",
                    args: { view: "web" },
                  },
                ]
              : []),
            { kind: "tool_call", id: "click", tool: "web_click", args: { view: "web", ref: "e1" } },
            { kind: "turn_end", reason: "done" },
          ],
        ],
        deps: {
          replayCache,
          retries: 0,
          healModel: "fake-cheap-model",
          healModelAccess: "env",
          principalId: "fake-healer",
        },
        onToolCall: async (call) => {
          f.stages[0].append({
            kind: "action",
            by: "agent",
            actor: "visitor",
            step: "open",
            tool: call.tool,
            args: call.args,
            ...(call.tool === "web_click" && {
              target: { layer: "semantic" as const, role: "button", name: "Log in" },
            }),
            ok: true,
            ms: 1,
          });
          return { ok: true, data: {}, ms: 1 };
        },
      });
      const normal = vi.fn(async () => {
        throw new Error("Must use healing runtime");
      });
      f.deps.healRuntime = f.runtime;
      f.deps.runtime = { id: "unused", start: normal };
      const completed = [{ tool: "web_reload" as const, args: { view: "web" } }];
      warm(
        f,
        replayCache,
        {
          ok: false,
          commandIndex: 1,
          reason: "Changed button",
          retrySafe: true,
          completed,
        },
        [
          ...completed,
          {
            tool: "web_click",
            args: { view: "web" },
            target: { layer: "semantic", role: "button", name: "Sign in" },
          },
        ]
      );
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(normal).not.toHaveBeenCalled();
      expect(f.runtime.starts[0]).toMatchObject({ model: "fake-cheap-model" });
      expect(replayCache.append.mock.calls[0][0]).toMatchObject({
        healedBy: "fake-healer",
        healing: { sourceVersion: 1, mode: overlap ? "review" : "auto" },
        ...(overlap && { approval: "pending" }),
        commands: [
          completed[0],
          {
            tool: "web_click",
            args: { view: "web" },
            target: { layer: "semantic", role: "button", name: "Log in" },
          },
        ],
      });
      expect(kinds(f.store, "run-1", "heal_result")).toMatchObject([
        { outcome: "passed", cache: overlap ? "pending" : "saved" },
      ]);
      expect(
        kinds(f.store, "run-1", "step_phase").some(
          (event) => event.kind === "step_phase" && event.phase === "healing"
        )
      ).toBe(true);
    }
  );
  it("continues after unavailable screenshots but does not cache uncertain replay effects", async () => {
    const replayCache = { ...cache(), pending: vi.fn(async () => []) };
    const f = setup({
      flow: {
        steps: [{ id: "open", do: "Finish from here", expect: [{ "web.images_loaded": {} }] }],
      },
      turns: [
        [
          { kind: "tool_call", id: "click", tool: "web_click", args: { view: "web", ref: "e1" } },
          { kind: "turn_end", reason: "done" },
        ],
      ],
      deps: { replayCache, retries: 0, actionEventsTimeoutMs: 20 },
      onToolCall: async (call) => {
        f.stages[0].append({
          kind: "action",
          by: "agent",
          actor: "visitor",
          step: "open",
          tool: call.tool,
          args: call.args,
          target: { layer: "semantic", role: "button", name: "Log in" },
          ok: true,
          ms: 1,
        });
        return { ok: true, data: {}, ms: 1 };
      },
    });
    warm(f, replayCache, { ok: false, commandIndex: 0, reason: "Transport lost; effects unknown" });
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      Object.assign(connect(handle), {
        executeTools: async () => {
          throw new Error("Screenshot unavailable");
        },
      });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(replayCache.append).not.toHaveBeenCalled();
    expect(kinds(f.store, "run-1", "heal_result")).toMatchObject([
      { outcome: "passed", cache: "unavailable" },
    ]);
  });
  const sharedView = (setupHooks: { hook: string; params?: JsonObject }[] = []) => {
    const f = setup({
      flow: {
        actors: {
          alice: { views: ["web"], lease: "qa-a" },
          bob: { views: ["web"], lease: "qa-b" },
        },
        views: { web: { surface: "web", start: "/{{lease.self.workspace}}/dashboard" } },
        setup: setupHooks,
        steps: [
          { id: "alice-open", actor: "alice", do: "Open", expect: [{ "web.images_loaded": {} }] },
          { id: "bob-open", actor: "bob", do: "Open", expect: [{ "web.images_loaded": {} }] },
        ],
      },
      deps: { retries: 0 },
    });
    const leases = f.leases;
    f.deps.leases = {
      acquire: async (spec, signal) => ({
        ...(await leases.acquire(spec, signal)),
        resources: {
          "qa-a": { email: "a@example.test", workspace: "shared" },
          "qa-b": { email: "b@example.test", workspace: "other" },
        },
      }),
      release: async () => {},
    };
    return f;
  };

  it("resolves lease.self to each actor's own lease in a shared view", async () => {
    const f = sharedView();
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    const opened = Object.fromEntries(
      f.stages[0].openRequests.map((request) => [
        request.actor,
        request.type === "page" ? request.url : undefined,
      ])
    );
    expect(opened).toEqual({
      alice: "https://staging.example.test/shared/dashboard",
      bob: "https://staging.example.test/other/dashboard",
    });
  });

  it("leaves lease.self unresolved in hook params, which belong to no actor", async () => {
    const f = sharedView([{ hook: "workspace.ready", params: { who: "{{lease.self.email}}" } }]);
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("error");
    expect(f.hooks.calls.map((call) => call.hook)).not.toContain("workspace.ready");
  });

  it("excludes concurrent replay from the shared action budget", async () => {
    const replayCache = cache();
    const f = setup({
      flow: {
        actors: { alice: { views: ["web"] }, bob: { views: ["web"] } },
        steps: [
          { id: "alice-open", actor: "alice", do: "Open", expect: [{ "web.images_loaded": {} }] },
          { id: "bob-open", actor: "bob", do: "Open", expect: [{ "web.images_loaded": {} }] },
        ],
        budget: { actions: 1 },
      },
      deps: { replayCache, retries: 0 },
    });
    const replay = warm(f, replayCache);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const start = f.runtime.start.bind(f.runtime);
    vi.spyOn(f.runtime, "start").mockImplementation(async (options) => {
      release();
      return start(options);
    });
    replay.mockImplementation(async () => {
      if (replay.mock.calls.length === 2) release();
      await gate;
      return { ok: true };
    });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(replay).toHaveBeenCalledTimes(2);
    expect(f.runtime.starts).toHaveLength(0);
  });
  it.each([0, 1, 3])(
    "hands replay failure index %s to the agent with the completed prefix and mutation warning",
    async (commandIndex) => {
      const replayCache = cache();
      const f = setup({ deps: { replayCache, retries: 0 } });
      warm(f, replayCache, { ok: false, commandIndex, reason: "Target changed" });
      const latest = replayCache.latest.getMockImplementation()!;
      replayCache.latest.mockImplementation(async (key) => {
        const entry = await latest(key);
        return { ...entry, commands: Array.from({ length: 3 }, () => entry.commands[0]) };
      });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(f.runtime.starts).toHaveLength(1);
      const instruction = f.runtime.sessions[0].instructions[0];
      expect(instruction).toContain(`command index ${commandIndex} (zero-based)`);
      expect(instruction).toContain(`${commandIndex} of 3 commands completed successfully`);
      if (commandIndex) expect(instruction).toContain(`indices 0 through ${commandIndex - 1}`);
      expect(instruction).toContain("Inspect the current state");
      expect(instruction).toContain("Do not repeat completed mutations");
      expect(instruction).toContain("failed command may also have taken effect");
      expect(replayCache.append).not.toHaveBeenCalled();
      expect(kinds(f.store, "run-1", "cache_warning")[0]).toMatchObject({
        message: expect.stringContaining(`${commandIndex} of 3 commands completed successfully`),
      });
    }
  );
  it.each(["lookup", "replay"])(
    "distinguishes a cache %s exception from a replay with unknown effects",
    async (operation) => {
      const replayCache = cache();
      const f = setup({ deps: { replayCache, retries: 0 } });
      const replay = warm(f, replayCache);
      const error = new Error("fake-private-storage-error");
      if (operation === "lookup") replayCache.latest.mockRejectedValue(error);
      else replay.mockRejectedValue(error);
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      const instruction = f.runtime.sessions[0].instructions[0];
      const warning = kinds(f.store, "run-1", "cache_warning")[0];
      if (operation === "lookup") {
        expect(replay).not.toHaveBeenCalled();
        expect(warning).toMatchObject({
          message: expect.stringContaining("Replay cache was not used"),
        });
        expect(instruction).toContain("No cached commands were sent to the stage");
        expect(instruction).not.toContain("failed command may also have taken effect");
      } else {
        expect(warning).toMatchObject({
          message: expect.stringContaining(
            "Replay execution failed; completed command count is unknown"
          ),
        });
        expect(instruction).toContain("failed command may also have taken effect");
      }
      expect(JSON.stringify(events(f.store, "run-1"))).not.toContain(error.message);
      expect(replayCache.append).not.toHaveBeenCalled();
    }
  );
  it.each(["lookup", "replay"])(
    "bounds a hanging cache %s by the step deadline",
    async (operation) => {
      const replayCache = cache();
      const f = setup({
        flow: {
          steps: [
            { id: "open", do: "Open", expect: [{ "web.images_loaded": {} }], within: "20ms" },
          ],
        },
        deps: { replayCache, retries: 0 },
      });
      const replay = warm(f, replayCache);
      if (operation === "lookup")
        replayCache.latest.mockImplementation(() => new Promise(() => {}));
      else
        replay.mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { ok: true };
        });
      expect((await runFlow(f.plan, f.deps)).runs).toMatchObject([
        { verdict: "error", reason: "Step open failed with timeout: Step exceeded 20ms" },
      ]);
      expect(kinds(f.store, "run-1", "step_finished")).toMatchObject([
        { status: "failed", reason: "timeout: Step exceeded 20ms" },
      ]);
      expect(f.runtime.starts).toHaveLength(0);
      expectCleanedUp(f);
    }
  );
  it.each(["secret", "encoded", "key", "origin", "injection"])(
    "rejects a tampered %s cache before executing it",
    async (kind) => {
      const replayCache = cache();
      const f = setup({ deps: { replayCache, retries: 0, secrets: ["fake-private-value"] } });
      const replay = warm(f, replayCache);
      const valid = replayCache.latest.getMockImplementation()!;
      replayCache.latest.mockImplementation(async (key) => {
        const entry = await valid(key);
        if (kind === "origin") entry.key = { ...entry.key, targetOriginHash: "0".repeat(64) };
        else
          entry.commands = [
            {
              tool: "web_fill",
              args:
                kind === "key"
                  ? { "fake-private-value": "x" }
                  : kind === "injection"
                    ? { view: "{{secrets.password}}", value: "safe" }
                    : {
                        value:
                          kind === "secret" ? "fake-private-value" : btoa("fake-private-value"),
                      },
              target: { layer: "semantic", label: "Name" },
            },
          ];
        return entry;
      });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(replay).not.toHaveBeenCalled();
      expect(f.runtime.starts).toHaveLength(1);
      expect(f.runtime.sessions[0].instructions[0]).toContain(
        "No cached commands were sent to the stage"
      );
      expect(f.runtime.sessions[0].instructions[0]).not.toContain(
        "failed command may also have taken effect"
      );
    }
  );
  it("does not read the cache with replay off and still writes successful steps", async () => {
    const replayCache = cache();
    const f = setup({ deps: { replayCache, replay: "off", retries: 0 } });
    const replay = warm(f, replayCache);
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(replayCache.latest).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
    expect(replayCache.append).toHaveBeenCalledTimes(2);
  });
  it("writes every expect step and uses the unresolved definition hash", async () => {
    const replayCache = cache();
    const f = setup({ deps: { replayCache } });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(replayCache.append.mock.calls.map(([draft]) => draft.key.stepHash)).toEqual(
      f.plan.lanes[0].steps.map((step) => step.stepHash)
    );
    expect(replayCache.append).toHaveBeenCalledTimes(2);
  });
  it("does not cache failed steps or judge-only steps", async () => {
    for (const flow of [{}, { steps: [{ do: "Read", judge: "Looks good" }] }]) {
      const replayCache = cache();
      const f = setup({ flow, expects: [[miss]], deps: { replayCache, retries: 0 } });
      await runFlow(f.plan, f.deps);
      expect(replayCache.append).not.toHaveBeenCalled();
    }
  });
  it("separates otherwise identical steps run against different targets", async () => {
    const replayCache = cache();
    for (const url of ["https://staging.example.test/", "https://prod.example.test/"]) {
      const f = setup({ deps: { replayCache, target: { url } } });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    }
    const first = replayCache.append.mock.calls[0][0].key;
    const second = replayCache.append.mock.calls[2][0].key;
    expect(first.stepHash).toBe(second.stepHash);
    expect(first.targetOriginHash).toMatch(/^[a-f0-9]{64}$/);
    expect(first.targetOriginHash).not.toBe(second.targetOriginHash);
  });
  it("pairs original secret references with trusted stage targets", async () => {
    const replayCache = cache();
    const f = setup({
      turns: [
        [
          {
            kind: "tool_call",
            id: "fill",
            tool: "web_fill",
            args: { view: "web", ref: "e1", value: "{{secrets.password}}" },
          },
          { kind: "turn_end", reason: "done" },
        ],
        done,
      ],
      deps: { replayCache, secrets: ["fake-private-password"] },
      onToolCall: async (call) => {
        f.stages[0].append({
          kind: "action",
          by: "agent",
          actor: "visitor",
          step: "open",
          tool: call.tool,
          args: { ...call.args, value: "***" },
          target: { layer: "semantic", ref: "e1", role: "textbox", name: "Password" },
          ok: true,
          ms: 1,
        });
        return { ok: true, data: {}, ms: 1 };
      },
    });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(replayCache.append.mock.calls[0][0].commands[0].args.value).toBe("{{secrets.password}}");
    expect(JSON.stringify(replayCache.append.mock.calls)).not.toContain("fake-private-password");
  });
  it("warns without exposing storage errors, completes later steps and still cleans up", async () => {
    const replayCache = cache();
    replayCache.append.mockRejectedValue(new Error("Cache disk failed: fake-private-password"));
    const f = setup({ deps: { replayCache, retries: 0 } });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(replayCache.append).toHaveBeenCalledTimes(2);
    expect(kinds(f.store, "run-1", "cache_warning").map((event) => event.step)).toEqual([
      "open",
      "read",
    ]);
    expect(JSON.stringify(events(f.store, "run-1"))).not.toContain("fake-private-password");
    expect(f.executor.handles[0].disposed).toBe(true);
  });
  it("does not charge slow cache failures against the run budget", async () => {
    const replayCache = cache();
    replayCache.append.mockImplementation(
      () =>
        new Promise((_, reject) => setTimeout(() => reject(new Error("Storage unavailable")), 120))
    );
    const f = setup({
      flow: { budget: { minutes: 0.001 } },
      deps: { replayCache, retries: 0 },
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.verdict).toBe("passed");
    expect(result.runs[0].cleanupErrors).toEqual([]);
    expect(replayCache.append).toHaveBeenCalledTimes(2);
    expect(kinds(f.store, "run-1", "cache_warning")).toHaveLength(2);
    expect(f.executor.handles[0].disposed).toBe(true);
    expect(f.leases.released).toHaveLength(1);
  });
  it("bounds stalled writes after releasing resources and ignores their late failures", async () => {
    const replayCache = cache();
    const rejectWrites: ((error: Error) => void)[] = [];
    replayCache.append.mockImplementation(
      () => new Promise((_, reject) => rejectWrites.push(reject))
    );
    const f = setup({ deps: { replayCache, retries: 0, cacheWriteTimeoutMs: 10 } });
    const running = runFlow(f.plan, f.deps);
    await vi.waitFor(() => expect(f.executor.handles[0]?.disposed).toBe(true));
    expect(f.leases.released).toHaveLength(1);
    const result = await running;
    expect(result.verdict).toBe("passed");
    expect(result.runs[0].cleanupErrors).toEqual([]);
    expect(replayCache.append).toHaveBeenCalledTimes(2);
    expect(kinds(f.store, "run-1", "cache_warning")).toHaveLength(2);
    const saved = JSON.stringify(events(f.store, "run-1"));
    for (const reject of rejectWrites) reject(new Error("Late fake-private-password failure"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.stringify(events(f.store, "run-1"))).toBe(saved);
  });
  it("cancels and cleans up without waiting for an unresponsive cache", async () => {
    const controller = new AbortController();
    const replayCache = cache();
    replayCache.append.mockImplementation(() => {
      controller.abort();
      return new Promise(() => {});
    });
    const f = setup({ deps: { replayCache, retries: 0, cacheWriteTimeoutMs: 10_000 } });
    const result = await runFlow(f.plan, f.deps, controller.signal);
    expect(result.verdict).toBe("canceled");
    expect(result.runs[0].cleanupErrors).toEqual([]);
    expect(f.executor.handles[0].disposed).toBe(true);
    expect(f.leases.released).toHaveLength(1);
    expect(kinds(f.store, "run-1", "cache_warning")).toHaveLength(1);
  });
  it("stops the final cache wait when the caller cancels after resource cleanup", async () => {
    const controller = new AbortController();
    const replayCache = cache();
    replayCache.append.mockImplementation(() => new Promise(() => {}));
    const f = setup({ deps: { replayCache, retries: 0, cacheWriteTimeoutMs: 10_000 } });
    let finished = false;
    const running = runFlow(f.plan, f.deps, controller.signal).then((result) => {
      finished = true;
      return result;
    });
    await vi.waitFor(() => expect(f.executor.handles[0]?.disposed).toBe(true));
    expect(finished).toBe(false);
    expect(f.leases.released).toHaveLength(1);
    controller.abort();
    const result = await running;
    expect(result.runs[0].cleanupErrors).toEqual([]);
    expect(kinds(f.store, "run-1", "cache_warning")).toHaveLength(2);
  });
  it("skips unpairable arguments and literal private data", async () => {
    for (const value of ["public", "fake-private-password"]) {
      const replayCache = cache();
      const f = setup({
        turns: [
          [
            {
              kind: "tool_call",
              id: "fill",
              tool: "web_fill",
              args: { view: "web", ref: "e1", value },
            },
            { kind: "turn_end", reason: "done" },
          ],
          done,
        ],
        deps: { replayCache, secrets: ["fake-private-password"] },
        onToolCall: async (call) => {
          f.stages[0].append({
            kind: "action",
            by: "agent",
            actor: "visitor",
            step: "open",
            tool: call.tool,
            args: { ...call.args, ref: value === "public" ? "different-ref" : "e1" },
            target: { layer: "semantic", role: "textbox", name: "Password" },
            ok: true,
            ms: 1,
          });
          return { ok: true, data: {}, ms: 1 };
        },
      });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(replayCache.append.mock.calls.some(([entry]) => entry.step === "open")).toBe(false);
    }
  });
});

describe("independent run reviewer", () => {
  const passReview: IndependentModel["complete"] = async ({ input }) => {
    const { steps } = input.evidence as unknown as ReviewEvidence;
    return {
      source: "fake-model",
      text: JSON.stringify({
        nonce: input.nonce,
        confidence: 0.95,
        reason: "Observed",
        checks: steps.flatMap(({ evidence }) =>
          ["do", "evidence", "wait", "scope", "other"].map((item) => ({
            actor: evidence.actor,
            step: evidence.step,
            item,
            status: "pass",
            reason: "Observed",
            eventSeqs: [],
            shots: [],
          }))
        ),
        findings: [],
      }),
    };
  };

  it.each(["events", "characters"])(
    "keeps decisive evidence after polling exceeds the %s limit",
    async (limit) => {
      const complete = vi.fn(passReview);
      const f = setup({
        flow: { steps: [{ id: "act", do: "Click Undo", expect: [{ "web.images_loaded": {} }] }] },
        turns: [tool],
        onToolCall: async () => {
          const stage = f.stages[0];
          const polls = limit === "events" ? 260 : 40;
          for (let i = 0; i < polls; i++) {
            stage.append({
              kind: "network",
              by: "system",
              actor: "visitor",
              step: "act",
              view: "web",
              url: `https://example.test/poll/${i}${limit === "characters" ? "x".repeat(3000) : ""}`,
              method: "GET",
              status: 200,
              ms: 1,
            });
            stage.append({
              kind: "console",
              by: "system",
              actor: "visitor",
              step: "act",
              view: "web",
              level: "debug",
              text: `poll ${i}`,
            });
            if (i === Math.floor(polls / 2))
              stage.append({
                kind: "network",
                by: "system",
                actor: "visitor",
                step: "act",
                view: "web",
                url: "https://example.test/items/42",
                method: "DELETE",
                status: 200,
                ms: 1,
              });
          }
          stage.append({
            kind: "action",
            by: "agent",
            actor: "visitor",
            step: "act",
            tool: "web_click",
            args: { ref: "undo" },
            ok: true,
            ms: 1,
            shot: "shots/undo.webp",
          });
          stage.append({
            kind: "network",
            by: "system",
            actor: "visitor",
            step: "act",
            view: "web",
            url: "https://example.test/undo",
            method: "POST",
            status: 500,
            ms: 2,
          });
          stage.append({
            kind: "console",
            by: "system",
            actor: "visitor",
            step: "act",
            view: "web",
            level: "error",
            text: "Undo request failed once",
          });
          return { ok: true, data: {}, ms: 1 };
        },
        deps: { reviewer: new ModelReviewer({ complete }), retries: 0 },
      });
      const view = { view: "web", text: "Restored", truncated: false, unavailable: false };
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async () => ({ views: [view] }),
        });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      const { steps } = complete.mock.calls[0]![0].input.evidence as unknown as ReviewEvidence;
      const bundle = steps[0]!.evidence;
      const polls = limit === "events" ? 260 : 40;
      const network = kinds(f.store, "run-1", "network").filter(
        (event) => event.kind === "network" && event.method === "GET"
      );
      const consoleEvents = kinds(f.store, "run-1", "console").filter(
        (event) => event.kind === "console" && event.level === "debug"
      );
      expect(network).toHaveLength(polls);
      expect(consoleEvents).toHaveLength(polls);
      const events = bundle.events;
      const retainedPolls = events.filter(
        (event) => event.kind === "network" && event.method === "GET"
      );
      const retainedLogs = events.filter(
        (event) => event.kind === "console" && event.level === "debug"
      );
      expect(bundle).toMatchObject({
        incomplete: false,
        views: [view],
        omittedEvents: {
          network: polls - retainedPolls.length,
          console: polls - retainedLogs.length,
        },
      });
      const sequences = events.map(({ seq }) => seq);
      expect(sequences).toEqual([...sequences].sort((a, b) => Number(a) - Number(b)));
      expect(sequences).toEqual(
        expect.arrayContaining([
          network[0]!.seq,
          network[polls - 1]!.seq,
          consoleEvents[0]!.seq,
          consoleEvents[polls - 1]!.seq,
        ])
      );
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "network", method: "DELETE", status: 200 }),
          expect.objectContaining({ kind: "network", method: "POST", status: 500 }),
          expect.objectContaining({ kind: "console", level: "error" }),
        ])
      );
      expect(JSON.stringify(events).length).toBeLessThanOrEqual(96_000);
      if (limit === "events") expect(events).toHaveLength(MAX_STEP_EVIDENCE_EVENTS);
      expect(bundle.events).toContainEqual(
        expect.objectContaining({ tool: "web_click", shot: "shots/undo.webp" })
      );
      expect(bundle.events).toContainEqual(
        expect.objectContaining({ kind: "expect_result", result: pass })
      );
      expect(evidenceBundleSchema.safeParse(bundle).success).toBe(true);
    }
  );

  it.each(["events", "characters"])(
    "marks the step incomplete when actions exceed the %s limit",
    async (limit) => {
      const complete = vi.fn(passReview);
      const count = limit === "events" ? 257 : 2;
      const f = setup({
        flow: { steps: [{ id: "act", do: "Read" }] },
        turns: [
          [tool[0]!, { kind: "tool_call", id: "drain", tool: "view_snapshot", args: {} }, tool[1]!],
        ],
        onToolCall: async (call) => {
          if (call.id === "drain") {
            await vi.waitFor(() => expect(kinds(f.store, "run-1", "action")).toHaveLength(count));
            return { ok: true, data: {}, ms: 1 };
          }
          for (let i = 0; i < count; i++) {
            f.stages[0].append({
              kind: "action",
              by: "agent",
              actor: "visitor",
              step: "act",
              tool: "web_click",
              args: { ref: limit === "characters" ? "x".repeat(48_000) : "e1" },
              ok: true,
              ms: 1,
            });
          }
          return { ok: true, data: {}, ms: 1 };
        },
        deps: { reviewer: new ModelReviewer({ complete }), retries: 0 },
      });
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async () => ({
            views: [{ view: "web", text: "Ready", truncated: false, unavailable: false }],
          }),
        });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("inconclusive");
      expect(complete).not.toHaveBeenCalled();
      expect(kinds(f.store, "run-1", "reviewer_result")[0]).toMatchObject({
        result: {
          status: "incomplete",
          reason: "Reviewer evidence is incomplete",
          evidence: {
            input: {
              evidence: {
                steps: [{ evidence: { incomplete: true, omittedEvents: { action: 1 } } }],
              },
            },
          },
        },
      });
    }
  );

  it("aggregates interleaved endpoint requests across actions and assertions", async () => {
    const evaluate = vi.fn<NonNullable<ConductorDeps["reviewer"]>["evaluate"]>(async () => ({
      status: "completed",
      reason: "Observed",
      checks: [],
      findings: [],
    }));
    const f = setup({
      flow: { steps: [{ id: "act", do: "Read" }] },
      turns: [
        [
          tool[0]!,
          { kind: "tool_call", id: "drain", tool: "view_snapshot", args: {}, executed: false },
          tool[1]!,
        ],
      ],
      onToolCall: async (call) => {
        if (call.id === "drain") {
          await vi.waitFor(() => expect(kinds(f.store, "run-1", "network")).toHaveLength(6));
          return { ok: true, data: {}, ms: 1 };
        }
        for (const boundary of ["action", "expect_result", "end"]) {
          for (let i = 0; i < 2; i++)
            f.stages[0].append({
              kind: "network",
              by: "system",
              actor: "visitor",
              step: "act",
              view: "web",
              url: `https://example.test/data/${i}`,
              method: "GET",
              status: 200,
              ms: boundary === "end" ? 9 : i + 1,
            });
          if (boundary === "action")
            f.stages[0].append({
              kind: "action",
              by: "agent",
              actor: "visitor",
              step: "act",
              tool: "web_click",
              args: {},
              ok: true,
              ms: 1,
            });
          if (boundary === "expect_result")
            f.stages[0].append({
              kind: "expect_result",
              by: "conductor",
              actor: "visitor",
              step: "act",
              condition: { type: "web.images_loaded" },
              result: pass,
            });
        }
        return { ok: true, data: {}, ms: 1 };
      },
      deps: { reviewer: { evaluate }, actionEventsTimeoutMs: 5, retries: 0 },
    });
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      Object.assign(connect(handle), {
        captureEvidence: async () => ({
          views: [{ view: "web", text: "Ready", truncated: false, unavailable: false }],
        }),
      });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    const bundle = evaluate.mock.calls[0]![0].steps[0]!.evidence;
    expect(bundle.events.map((event) => event.kind)).toEqual([
      "network",
      "network",
      "action",
      "expect_result",
    ]);
    const requests = kinds(f.store, "run-1", "network");
    expect(bundle.events.slice(0, 2)).toMatchObject([
      { seq: requests[0]!.seq, occurrences: 3, maxMs: 9, lastSeq: requests[4]!.seq },
      { seq: requests[1]!.seq, occurrences: 3, maxMs: 9, lastSeq: requests[5]!.seq },
    ]);
  });

  it("reviews the recorded stale-edit traffic shape across action boundaries", async () => {
    const complete = vi.fn(passReview);
    const f = setup({
      flow: { steps: [{ id: "act", do: "Read", expect: [{ "web.images_loaded": {} }] }] },
      turns: [
        [
          tool[0]!,
          { kind: "tool_call", id: "after-traffic", tool: "view_snapshot", args: {} },
          tool[1]!,
        ],
      ],
      onToolCall: async (call) => {
        if (call.id === "after-traffic") {
          await vi.waitFor(() => expect(kinds(f.store, "run-1", "network")).toHaveLength(303));
          return { ok: true, data: {}, ms: 1 };
        }
        const stage = f.stages[0];
        for (const item of staleEditEvidence) {
          if (typeof item === "number")
            stage.append({
              kind: "network",
              by: "system",
              actor: "visitor",
              step: "act",
              view: "web",
              url: `https://example.test/resource${item}`,
              method: "GET",
              status: 200,
              ms: 1,
            });
          else
            stage.append({
              kind: "action",
              by: "agent",
              actor: "visitor",
              step: "act",
              tool: item,
              args: {},
              ok: true,
              ms: 1,
            });
        }
        return { ok: true, data: {}, ms: 1 };
      },
      deps: { reviewer: new ModelReviewer({ complete }), retries: 0 },
    });
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      Object.assign(connect(handle), {
        captureEvidence: async () => ({
          views: [{ view: "web", text: "Ready", truncated: false, unavailable: false }],
        }),
      });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(complete).toHaveBeenCalledOnce();
    const input = complete.mock.calls[0]![0].input.evidence as unknown as ReviewEvidence;
    const evidence = input.steps[0]!.evidence;
    expect(evidence.incomplete).toBe(false);
    expect(evidence.events).toHaveLength(132);
    expect(evidenceBundleSchema.safeParse(evidence).success).toBe(true);
    expect(reviewEvidenceSchema.safeParse(input).success).toBe(true);
    expect(evidence.events.filter((event) => event.kind === "action")).toHaveLength(16);
    expect(evidence.events.filter((event) => event.kind === "expect_result")).toHaveLength(1);
    const network = evidence.events.filter((event) => event.kind === "network");
    expect(network).toHaveLength(115);
    expect(new Set(network.map((event) => event.url)).size).toBe(115);
    expect(kinds(f.store, "run-1", "network")).toHaveLength(303);
  });

  it.each(["passed", "late-fail", "incomplete", "incomplete-and-fail"])(
    "batches all reviewer steps and retains later judge observations (%s)",
    async (mode) => {
      const judge = vi.fn(async (_condition: string, evidence: JsonObject) => {
        expect(evidence).toMatchObject({
          step: "step33",
          events: expect.arrayContaining([expect.objectContaining({ kind: "expect_result" })]),
        });
        return { verdict: "passed" as const, reason: "Observed", evidence: {} };
      });
      const review = vi.fn(async (evidence: import("./protocol").ReviewEvidence) => {
        expect(evidence.steps.length).toBeLessThanOrEqual(32);
        expect(evidence.incomplete).toBe(false);
        const first = evidence.steps[0]!.evidence.step === "step1";
        return {
          status:
            mode.startsWith("incomplete") && first
              ? ("incomplete" as const)
              : ("completed" as const),
          reason: "Observed",
          findings: [],
          checks: evidence.steps.flatMap(({ evidence }) =>
            ["do", "evidence", "wait", "scope", "other"].map((item) => ({
              actor: evidence.actor,
              step: evidence.step,
              item: item as import("./protocol").ReviewerResult["checks"][number]["item"],
              status:
                !first && mode.includes("fail") && item === "wait"
                  ? ("fail" as const)
                  : ("pass" as const),
              reason: "Observed",
              eventSeqs: [],
              shots: [],
            }))
          ),
        };
      });
      const f = setup({
        flow: {
          steps: Array.from({ length: 33 }, (_, index) => ({
            id: `step${index + 1}`,
            do: "Read",
            expect: [{ "web.images_loaded": {} }],
            ...(index === 32 && { judge: "Result is visible" }),
          })),
        },
        turns: Array.from({ length: 33 }, () => done),
        expects: [Array.from({ length: 33 }, () => pass)],
        deps: { judge: { evaluate: judge }, reviewer: { evaluate: review }, retries: 0 },
      });
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async () => ({
            views: [{ view: "visitor.web", text: "Ready", truncated: false, unavailable: false }],
          }),
        });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe(
        mode.includes("fail") ? "failed" : mode === "incomplete" ? "inconclusive" : "passed"
      );
      expect(judge).toHaveBeenCalledOnce();
      expect(review.mock.calls.map(([e]) => e.steps.length)).toEqual([32, 1]);
      expect(review.mock.calls[1]![0].steps[0]!.evidence.step).toBe("step33");
      expect(kinds(f.store, "run-1", "reviewer_result")).toHaveLength(2);
      expectCleanedUp(f);
    }
  );
  it.each([4, 18_000])(
    "completes a 33-step flow within each model input and rubric limit (text length %i)",
    async (textLength) => {
      const text = "x".repeat(textLength);
      const batchSizes: number[] = [];
      const complete = vi.fn<IndependentModel["complete"]>(async ({ input }) => {
        expect(JSON.stringify(input).length).toBeLessThanOrEqual(256_000);
        const { steps } = input.evidence as unknown as ReviewEvidence;
        batchSizes.push(steps.length);
        return {
          source: "fake-local-model",
          text: JSON.stringify({
            nonce: input.nonce,
            confidence: 0.95,
            reason: "Observed all steps",
            checks: steps.flatMap(({ evidence }) =>
              ["do", "evidence", "wait", "scope", "other"].map((item) => ({
                actor: evidence.actor,
                step: evidence.step,
                item,
                status: "pass",
                reason: "Observed",
                eventSeqs: [],
                shots: [],
              }))
            ),
            findings: [],
          }),
        };
      });
      const f = setup({
        flow: {
          steps: Array.from({ length: 33 }, (_, i) => ({
            id: `step${i + 1}`,
            do: "Read",
            expect: [{ "web.images_loaded": {} }],
          })),
        },
        turns: Array.from({ length: 33 }, () => done),
        expects: [Array.from({ length: 33 }, () => pass)],
        deps: { reviewer: new ModelReviewer({ complete }), retries: 0 },
      });
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async () => ({
            views: [{ view: "visitor.web", text, truncated: false, unavailable: false }],
          }),
        });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(batchSizes.reduce((sum, count) => sum + count, 0)).toBe(33);
      expect(Math.max(...batchSizes)).toBeLessThanOrEqual(32);
      if (text.length > 1000) expect(batchSizes.length).toBeGreaterThan(2);
      else expect(batchSizes).toEqual([32, 1]);
      expect(
        kinds(f.store, "run-1", "reviewer_result").every(
          (event) => event.kind === "reviewer_result" && event.result.status === "completed"
        )
      ).toBe(true);
      expectCleanedUp(f);
    }
  );
  it("reviews every retry after a reviewer downgrade", async () => {
    const evaluate = vi.fn(async () => ({
      status: "completed" as const,
      reason: "Still loading",
      findings: [],
      checks: [
        {
          item: "wait" as const,
          actor: "visitor",
          step: "open",
          status: "fail" as const,
          reason: "Still loading",
          eventSeqs: [1],
          shots: [],
        },
      ],
    }));
    const f = setup({ deps: { reviewer: { evaluate }, retries: 1 } });
    const result = await runFlow(f.plan, f.deps);
    expect(result.runs.map((run) => run.verdict)).toEqual(["failed", "failed"]);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expectCleanedUp(f, 2);
  });
  it("keeps cancellation during review and still cleans up", async () => {
    const controller = new AbortController();
    const evaluate = vi.fn(async () => {
      controller.abort();
      return { status: "completed" as const, reason: "No problems", checks: [], findings: [] };
    });
    const f = setup({ deps: { reviewer: { evaluate } } });
    expect((await runFlow(f.plan, f.deps, controller.signal)).verdict).toBe("canceled");
    expectCleanedUp(f);
  });
  it.each(["T1", "T2", "T3", "T4"] as const)(
    "applies the %s cost policy and preserves actor isolation",
    async (tier) => {
      const evaluate = vi.fn(async (evidence: import("./protocol").ReviewEvidence) => {
        expect(JSON.stringify(evidence)).not.toContain("ACTOR-CLAIM");
        expect(evidence.steps).toHaveLength(2);
        return {
          status: "completed" as const,
          reason: "Stopped during loading",
          findings: [],
          checks: [
            {
              item: "wait" as const,
              actor: "visitor",
              step: "open",
              status: "fail" as const,
              reason: "Still Loading",
              eventSeqs: [],
              shots: ["shots/open.png"],
            },
          ],
        };
      });
      const f = setup({
        flow: { tier },
        turns: [
          [
            { kind: "text", text: "ACTOR-CLAIM: passed" },
            { kind: "turn_end", reason: "done" },
          ],
          done,
        ],
        deps: { reviewer: { evaluate }, retries: 0 },
      });
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async ({ step }: { step: string }) => ({
            views: [
              {
                view: "visitor.web",
                text: "Loading",
                shot: `shots/${step}.png`,
                truncated: false,
                unavailable: false,
              },
            ],
          }),
        });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe(tier === "T1" ? "passed" : "failed");
      expect(evaluate).toHaveBeenCalledTimes(tier === "T1" ? 0 : 1);
      expect(kinds(f.store, "run-1", "reviewer_result")).toMatchObject([
        { result: { status: tier === "T1" ? "skipped" : "completed" } },
      ]);
      expectCleanedUp(f);
    }
  );
  it.each(["T1", "T2"] as const)(
    "reviews failed %s runs without upgrading their verdict",
    async (tier) => {
      const evaluate = vi.fn(async () => ({
        status: "completed" as const,
        reason: "No further problems",
        checks: [],
        findings: [],
      }));
      const f = setup({
        flow: { tier },
        expects: [[miss, pass]],
        deps: { reviewer: { evaluate }, retries: 0 },
      });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("failed");
      expect(evaluate).toHaveBeenCalledOnce();
    }
  );
  it.each(["throw", "hang", "invalid"])(
    "marks passed runs inconclusive when the reviewer is %s",
    async (mode) => {
      const evaluate = vi.fn(async () => {
        if (mode === "throw") throw new Error("fake-sensitive-provider-error");
        if (mode === "hang") return new Promise<never>(() => {});
        return {} as never;
      });
      const f = setup({ deps: { reviewer: { evaluate }, reviewerTimeoutMs: 5, retries: 0 } });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("inconclusive");
      expect(kinds(f.store, "run-1", "reviewer_result")).toMatchObject([
        {
          verdict: "inconclusive",
          result: {
            status: "incomplete",
            checks: expect.arrayContaining([
              expect.objectContaining({ step: "open", item: "wait", status: "unknown" }),
            ]),
          },
        },
      ]);
      expect(JSON.stringify(kinds(f.store, "run-1", "reviewer_result"))).not.toContain(
        "fake-sensitive-provider-error"
      );
      expectCleanedUp(f);
    }
  );
});

describe("independent screenshot capture", () => {
  const image = {
    data: Buffer.from("unique fixture pixels").toString("base64"),
    mimeType: "image/jpeg" as const,
    width: 40,
    height: 20,
  };
  const reviewResult = {
    status: "completed" as const,
    reason: "Observed",
    checks: [],
    findings: [],
  };
  it.each([
    [true, true],
    [false, true],
    [true, false],
    [false, false],
  ])(
    "captures judge=%s / reviewer=%s independently and freezes each step phase",
    async (judgeScreenshots, reviewerScreenshots) => {
      const judge = vi.fn<NonNullable<ConductorDeps["judge"]>["evaluate"]>(async () => ({
        verdict: "passed",
        reason: "Observed",
        evidence: {},
      }));
      const review = vi.fn<NonNullable<ConductorDeps["reviewer"]>["evaluate"]>(
        async () => reviewResult
      );
      const f = setup({
        flow: { steps: baseFlow.steps!.map((step) => ({ ...step, judge: "Looks right" })) },
        deps: {
          judge: { evaluate: judge },
          reviewer: { evaluate: review },
          judgeScreenshots,
          reviewerScreenshots,
          retries: 0,
        },
      });
      const capture = vi.fn<NonNullable<StageClient["captureEvidence"]>>(
        async ({ actor, step, screenshots, phase = "after" }) => ({
          views: [
            {
              view: `${actor}.web`,
              text: step,
              shot: `shots/${step}-${phase}.png`,
              truncated: false,
              unavailable: false,
            },
          ],
          ...(screenshots && {
            screenshots: [
              { view: `${actor}.web`, phase, shot: `shots/${step}-${phase}.png`, image },
            ],
          }),
        })
      );
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), { captureEvidence: capture });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(judge).toHaveBeenCalledTimes(2);
      expect(review).toHaveBeenCalledOnce();
      for (const [, evidence] of judge.mock.calls) {
        const shots = evidence.screenshots as unknown as
          | { phase: string; image?: unknown }[]
          | undefined;
        expect(shots?.every((s) => s.phase === "after") ?? true).toBe(true);
        expect(JSON.stringify(evidence).includes(image.data)).toBe(judgeScreenshots);
      }
      const reviewed = review.mock.calls[0]![0];
      for (const step of reviewed.steps) {
        expect(JSON.stringify(step).includes(image.data)).toBe(reviewerScreenshots);
        if (!reviewerScreenshots && judgeScreenshots)
          expect(
            step.evidence.screenshots?.every((s) => s.omitted === "screenshots disabled")
          ).toBe(true);
        if (reviewerScreenshots)
          expect(step.evidence.screenshots!.map((s) => s.shot)).toEqual([
            `shots/${step.evidence.step}-before.png`,
            `shots/${step.evidence.step}-after.png`,
          ]);
      }
      expect(capture.mock.calls.filter(([r]) => r.phase === "before")).toHaveLength(
        reviewerScreenshots ? 2 : 0
      );
      expect(capture.mock.calls.filter(([r]) => r.screenshots)).toHaveLength(
        (reviewerScreenshots ? 2 : 0) + (judgeScreenshots || reviewerScreenshots ? 2 : 0)
      );
      expectCleanedUp(f);
    }
  );
  it.each([true, false])(
    "T1 passed=%s skips pre-step capture and explains missing before images on failure",
    async (passed) => {
      const evaluate = vi.fn<NonNullable<ConductorDeps["reviewer"]>["evaluate"]>(
        async () => reviewResult
      );
      const f = setup({
        flow: { tier: "T1" },
        ...(passed ? {} : { expects: [[miss, pass]] }),
        deps: { reviewer: { evaluate }, retries: 0 },
      });
      const capture = vi.fn<NonNullable<StageClient["captureEvidence"]>>(
        async ({ actor, step, phase = "after" }) => ({
          views: [{ view: `${actor}.web`, text: "Observed", truncated: false, unavailable: false }],
          screenshots: [{ view: `${actor}.web`, phase, shot: `shots/${step}.png`, image }],
        })
      );
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), { captureEvidence: capture });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe(passed ? "passed" : "failed");
      expect(capture.mock.calls.some(([r]) => r.phase === "before")).toBe(false);
      expect(evaluate).toHaveBeenCalledTimes(passed ? 0 : 1);
      if (!passed)
        expect(evaluate.mock.calls[0]![0].steps[0]!.evidence.screenshots).toContainEqual(
          expect.objectContaining({ phase: "before", omitted: "T1 skips pre-step screenshots" })
        );
    }
  );
  it("batches before/after images without losing any step or attachment", async () => {
    const counts: number[] = [];
    const complete = vi.fn<IndependentModel["complete"]>(async ({ input, images }) => {
      counts.push(images!.length);
      const { steps } = input.evidence as unknown as ReviewEvidence;
      return {
        source: "fake",
        text: JSON.stringify({
          nonce: input.nonce,
          confidence: 0.95,
          reason: "Observed",
          findings: [],
          checks: steps.flatMap(({ evidence }) =>
            ["do", "evidence", "wait", "scope", "other"].map((item) => ({
              actor: evidence.actor,
              step: evidence.step,
              item,
              status: "pass",
              reason: "Observed",
              eventSeqs: [],
              shots: [],
            }))
          ),
        }),
      };
    });
    const f = setup({
      flow: {
        steps: Array.from({ length: 9 }, (_, i) => ({
          id: `s${i}`,
          do: "Read",
          expect: [{ "web.images_loaded": {} }],
        })),
      },
      turns: Array.from({ length: 9 }, () => done),
      expects: [Array.from({ length: 9 }, () => pass)],
      deps: { reviewer: new ModelReviewer({ complete }), retries: 0 },
    });
    const connect = f.deps.connectStage;
    f.deps.connectStage = (handle) =>
      Object.assign(connect(handle), {
        captureEvidence: async ({
          step,
          phase = "after",
        }: {
          step: string;
          phase?: "before" | "after";
        }) => ({
          views: [{ view: "visitor.web", text: step, truncated: false, unavailable: false }],
          screenshots: [{ view: "visitor.web", phase, shot: `shots/${step}-${phase}.png`, image }],
        }),
      });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(counts).toEqual([16, 2]);
    expect(JSON.stringify(kinds(f.store, "run-1", "reviewer_result"))).not.toContain(image.data);
    expectCleanedUp(f);
  });
  it.each([true, false])(
    "never logs pixels when judge is skipped for incomplete=%s or throws",
    async (incomplete) => {
      const judge = vi.fn(async () => {
        throw new Error("Fake call failure");
      });
      const f = setup({
        flow: { steps: [{ id: "read", do: "Read", judge: "Looks right" }] },
        deps: { judge: { evaluate: judge }, retries: 0 },
      });
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async () => ({
            views: [
              { view: "visitor.web", text: "Saved", truncated: false, unavailable: incomplete },
            ],
            screenshots: [
              { view: "visitor.web", phase: "after" as const, shot: "shots/read.png", image },
            ],
          }),
        });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("inconclusive");
      expect(judge).toHaveBeenCalledTimes(incomplete ? 0 : 1);
      expect(JSON.stringify(kinds(f.store, "run-1", "judge_result"))).not.toContain(image.data);
    }
  );
});

describe("run cost budgets", () => {
  it("keeps an unknown charge visible alongside known subtotals and still enforces the limit", async () => {
    const f = setup({
      flow: { budget: { usd: 1 } },
      deps: { billing: "metered" },
      turns: [
        [
          { kind: "usage", inputTokens: 10, outputTokens: 2, costUnknown: true },
          { kind: "usage", inputTokens: 20, outputTokens: 4, costUsd: 1 },
          ...done,
        ],
      ],
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.runs).toMatchObject([
      {
        verdict: "error",
        errorReason: "budget",
        usage: { inputTokens: 30, outputTokens: 6, costUsd: 1, costUnknown: true },
      },
    ]);
    expect(kinds(f.store, "run-1", "usage")).toMatchObject([{ costUnknown: true }, { costUsd: 1 }]);
    expect(f.runtime.sessions.every((session) => session.closed)).toBe(true);
    expect(f.executor.handles[0].disposed).toBe(true);
  });
  it("interrupts explicit reported budgets when runtime usage reaches the limit", async () => {
    const f = setup({
      flow: { budget: { usd: 1, enforcement: "reported" } },
      deps: { billing: "metered" },
      turns: [[{ kind: "usage", inputTokens: 3, outputTokens: 4, costUsd: 1 }, ...done]],
    });
    expect((await runFlow(f.plan, f.deps)).runs[0]).toMatchObject({
      verdict: "error",
      errorReason: "budget",
    });
  });
  it("gives replacement sessions only the attempt's remaining reported dollars", async () => {
    const f = setup({
      flow: {
        budget: { usd: 1 },
        steps: [
          { id: "one", do: "Read", level: "semantic" },
          { id: "two", do: "Look", level: "pixel" },
        ],
      },
      deps: { billing: "metered" },
      turns: [[{ kind: "usage", inputTokens: 1, outputTokens: 1, costUsd: 0.25 }, ...done]],
    });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(f.runtime.starts.map((start) => start.maxBudgetUsd)).toEqual([1, 0.75]);
  });
  it("resets the runtime cap on each retried attempt", async () => {
    const f = setup({
      flow: { budget: { usd: 1 } },
      deps: { billing: "metered", retries: 1 },
      expects: [[miss], [pass, pass]],
      turns: [[{ kind: "usage", inputTokens: 1, outputTokens: 1, costUsd: 0.25 }, ...done], done],
    });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(f.runtime.starts.map((start) => start.maxBudgetUsd)).toEqual([1, 1]);
  });
  it.each(["subscription", "unspecified", "no-limit"] as const)(
    "does not pass runtime dollar caps for %s",
    async (mode) => {
      const f = setup({
        flow: mode === "no-limit" ? {} : { budget: { usd: 1 } },
        deps:
          mode === "unspecified"
            ? {}
            : { billing: mode === "no-limit" ? "metered" : "subscription" },
      });
      expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
      expect(f.runtime.starts.every((start) => start.maxBudgetUsd === undefined)).toBe(true);
    }
  );
  it("records an early runtime budget stop even below the reported run limit", async () => {
    const f = setup({
      flow: { budget: { usd: 1 } },
      deps: { billing: "metered" },
      turns: [
        [
          { kind: "usage", inputTokens: 1, outputTokens: 1, costUsd: 0.6 },
          { kind: "turn_end", reason: "budget" },
        ],
      ],
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.runs).toMatchObject([
      { verdict: "error", errorReason: "budget", usage: { costUsd: 0.6 } },
    ]);
    expect(f.runtime.sessions.every((s) => s.closed)).toBe(true);
    expect(f.executor.handles[0].disposed).toBe(true);
  });
  it("interrupts streaming USD usage, persists totals and cleans up", async () => {
    const f = setup({
      flow: { budget: { usd: 1 } },
      deps: { billing: "metered" },
      turns: [
        Array.from({ length: 100 }, () => ({
          kind: "usage" as const,
          inputTokens: 10,
          outputTokens: 2,
          costUsd: 0.1,
        })),
      ],
    });
    const result = await runFlow(f.plan, f.deps);
    expect(result.runs).toMatchObject([{ verdict: "error", errorReason: "budget" }]);
    const usage = f.store.getRun("run-1")!.result!.usage!;
    expect(usage.costUsd).toBeGreaterThanOrEqual(1);
    expect(usage.costUsd).toBeLessThanOrEqual(1.1);
    expect(usage.inputTokens).toBeLessThanOrEqual(110);
    expect(f.runtime.sessions.every((s) => s.closed)).toBe(true);
    expect(f.executor.handles[0].disposed).toBe(true);
    expect(f.leases.released).toHaveLength(1);
    expect(f.hooks.calls.some((call) => call.hook === "workspace.reset")).toBe(true);
  });
  it("does not enforce or record dollars for subscription runs", async () => {
    const f = setup({
      flow: { budget: { usd: 0.01 } },
      deps: { billing: "subscription" },
      turns: [
        [
          { kind: "usage", inputTokens: 12, outputTokens: 3, costUsd: 10, costUnknown: true },
          { kind: "turn_end", reason: "done" },
        ],
        done,
      ],
    });
    expect((await runFlow(f.plan, f.deps)).verdict).toBe("passed");
    expect(f.store.getRun("run-1")!.result!.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 3,
      actions: 0,
    });
    expect(kinds(f.store, "run-1", "usage")).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: "main", billing: "subscription" })])
    );
    expect(f.store.getRun("run-1")!.result!.usage?.costUsd).toBeUndefined();
    expect(f.store.getRun("run-1")!.result!.usage?.costUnknown).toBeUndefined();
    expect(kinds(f.store, "run-1", "usage").every((e) => !("costUsd" in e))).toBe(true);
    expect(kinds(f.store, "run-1", "usage").every((e) => !("costUnknown" in e))).toBe(true);
  });
});

describe("assessment cost accounting", () => {
  it.each(["judge", "reviewer"] as const)(
    "interrupts %s at the shared dollar limit",
    async (purpose) => {
      let interrupted = false;
      const charge = (
        signal?: AbortSignal,
        onUsage?: (usage: import("./protocol").Usage) => void
      ) => {
        onUsage?.({ inputTokens: 4, outputTokens: 2, costUsd: 0.25 });
        interrupted = signal?.aborted ?? false;
        signal?.throwIfAborted();
      };
      const f = setup({
        flow: {
          budget: { usd: 0.25 },
          steps: [
            {
              id: "read",
              do: "Read",
              expect: [{ "web.images_loaded": {} }],
              ...(purpose === "judge" && { judge: "Page is ready" }),
            },
          ],
        },
        deps: {
          billing: "metered",
          ...(purpose === "judge"
            ? {
                judge: {
                  evaluate: async (_condition, _evidence, signal, onUsage) => {
                    charge(signal, onUsage);
                    return { verdict: "passed", reason: "ready", evidence: {} };
                  },
                },
              }
            : {
                reviewer: {
                  evaluate: async (_evidence, signal, onUsage) => {
                    charge(signal, onUsage);
                    return {
                      status: "incomplete",
                      reason: "interrupted",
                      checks: [],
                      findings: [],
                      evidence: {},
                    };
                  },
                },
              }),
        },
      });
      const connect = f.deps.connectStage;
      f.deps.connectStage = (handle) =>
        Object.assign(connect(handle), {
          captureEvidence: async () => ({
            views: [{ view: "visitor.web", text: "Ready", truncated: false, unavailable: false }],
          }),
        });
      const result = await runFlow(f.plan, f.deps);
      expect(result.runs).toMatchObject([
        {
          verdict: "error",
          errorReason: "budget",
          usage: { inputTokens: 4, outputTokens: 2, costUsd: 0.25 },
        },
      ]);
      expect(interrupted).toBe(true);
      expectCleanedUp(f);
    }
  );
  it("keeps the run deadline active during reviewer work", async () => {
    const f = setup({
      flow: { budget: { minutes: 0.0005 } },
      deps: {
        reviewer: {
          evaluate: async (_evidence, signal) =>
            new Promise((_resolve, reject) =>
              signal!.addEventListener("abort", () => reject(signal!.reason), { once: true })
            ),
        },
      },
    });
    expect((await runFlow(f.plan, f.deps)).runs).toMatchObject([
      { verdict: "error", errorReason: "budget" },
    ]);
    expectCleanedUp(f);
  });
  it.each(["usd", "minutes"] as const)(
    "retains failed and retries when %s expires during review",
    async (limit) => {
      const f = setup({
        flow: { budget: limit === "usd" ? { usd: 0.25 } : { minutes: 0.001 } },
        expects: [[miss], [miss]],
        deps: {
          billing: "metered",
          reviewer: {
            evaluate: async (_evidence, signal, onUsage) => {
              if (limit === "usd") onUsage?.({ inputTokens: 4, outputTokens: 2, costUsd: 0.25 });
              return new Promise((_resolve, reject) => {
                if (signal!.aborted) reject(signal!.reason);
                else
                  signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
              });
            },
          },
        },
      });
      const result = await runFlow(f.plan, f.deps);
      expect(result.runs).toMatchObject([
        { verdict: "failed", errorReason: "budget" },
        { verdict: "failed", retryOf: "run-1", errorReason: "budget" },
      ]);
      for (const run of result.runs) {
        expect(run.reason).toContain("expect: URL is /");
        expect(kinds(f.store, run.runId, "reviewer_result")).toMatchObject([
          { originalVerdict: "failed", verdict: "failed", result: { status: "incomplete" } },
        ]);
      }
      expect(f.executor.handles.every((handle) => handle.disposed)).toBe(true);
    }
  );

  it("measures E2B lifetime through cleanup and excludes cache writes", async () => {
    const f = setup({ deps: { placement: "e2b" } });
    const hooks = f.deps.hooks;
    f.deps.hooks = {
      run: async (...args) => {
        f.clock.advance(30_000);
        return hooks.run(...args);
      },
    };
    expect((await runFlow(f.plan, f.deps)).runs[0]?.usage).toMatchObject({
      minutes: 1,
      e2bMinutes: 1,
    });
  });
});
