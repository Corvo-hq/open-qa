import { afterEach, expect, it, vi } from "vitest";
import { compile } from "./compile";
import { runFlow, type ConductorDeps } from "./conductor";
import { parseFlow } from "./flow";
import type { StageClient } from "./ports";
import { runEventSchema, type RunEvent } from "./protocol";
import { RunLog } from "./run-log";
import { SecretRedactor } from "./secret-redactor";
import { measureStageClock } from "./stage-clock";
import {
  FakeClock,
  FakeExecutor,
  FakeHooks,
  FakeStage,
  MemoryRunStore,
  ScriptedRuntime,
  type ScriptedToolHandler,
} from "./testing";

afterEach(() => vi.restoreAllMocks());
const running = new AbortController().signal;

/** A stage whose clock starts `behind` later, reached over trips of [there, back] milliseconds. */
function reached(behind: number, trips: [number, number][]) {
  const clock = new FakeClock(behind);
  const health = vi.fn(async () => {
    const [there, back] = trips[Math.min(health.mock.calls.length, trips.length) - 1]!;
    clock.advance(there);
    const t = clock.now() - behind;
    clock.advance(back);
    return { status: "ready" as const, t };
  });
  return { health, measure: () => measureStageClock({ health }, () => clock.now(), running) };
}

it("stops at the first round trip that is quick enough", async () => {
  const stage = reached(640, [[3, 5]]);
  expect(await stage.measure()).toEqual({ offset: 641, error: 5 });
  expect(stage.health).toHaveBeenCalledOnce();
});

it("narrows the range with every trip, and stays right about the worst error", async () => {
  // Connecting makes the first one slow; the others are lopsided in both directions.
  const stage = reached(5000, [
    [300, 40],
    [45, 5],
    [4, 70],
    [30, 34],
  ]);
  // The trip that was quickest there and the one that was quickest back decide together.
  expect(await stage.measure()).toEqual({ offset: 5001, error: 6 });
  expect(stage.health).toHaveBeenCalledTimes(3);
});

it.each([
  // Halfway through the trip would be 125 ms off here, however often it is repeated.
  [260, 10, { unavailable: "imprecise" }],
  [10, 260, { unavailable: "imprecise" }],
  // The largest worst error that still leaves room within 100 ms, and one past it.
  [98, 0, { offset: 591, error: 50 }],
  [100, 0, { unavailable: "imprecise" }],
])("uses an offset only when its worst error is small: %i ms there, %i back", async (...trip) => {
  const [there, back, expected] = trip;
  const stage = reached(640, [[there, back]]);
  const clock = await stage.measure();
  expect(clock).toEqual(expected);
  if ("offset" in clock) expect(Math.abs(clock.offset - 640)).toBeLessThanOrEqual(clock.error);
  expect(stage.health).toHaveBeenCalledTimes(10);
});

it("measures a stage that started before the run", async () => {
  const health = async () => ({ status: "ready" as const, t: 90_000 });
  expect(await measureStageClock({ health }, () => 200, running)).toEqual({
    offset: -89_800,
    error: 1,
  });
});

it("starts over when another stage process answers, whose clock started later", async () => {
  const clock = new FakeClock(10_000);
  // The first process started at 0, the one that replaced it at 9,000.
  const starts = [0, 9000, 9000, 9000];
  const health = async () => {
    clock.advance(20);
    const t = clock.now() - (starts.shift() ?? 9000);
    clock.advance(20);
    return { status: "ready" as const, t };
  };
  const measured = await measureStageClock({ health }, () => clock.now(), running);
  expect(measured).toEqual({ offset: 9000, error: 21 });
});

it("keeps what it has when a trip fails or time runs out, and says when it has nothing", async () => {
  for (const last of [
    () => Promise.reject(new Error("Connection lost")),
    // Ignores the signal, so only the deadline ends the wait.
    () => new Promise<never>(() => {}),
  ]) {
    const deadline = new AbortController();
    const clock = new FakeClock(500);
    const health = vi.fn(async () => {
      if (health.mock.calls.length > 1) {
        setImmediate(() => deadline.abort());
        return last();
      }
      clock.advance(40);
      return { status: "ready" as const, t: 0 };
    });
    const now = () => clock.now();
    const measured = await measureStageClock({ health }, now, deadline.signal);
    expect(measured).toEqual({ offset: 520, error: 21 });
    expect(await measureStageClock({ health }, now, deadline.signal)).toEqual({
      unavailable: "unanswered",
    });
  }
});

it("logs stage events in run time, from their arrival until the offset is known", async () => {
  const store = new MemoryRunStore();
  await store.createRun({ id: "run", flow: "fake", startedAt: 1000 });
  const clock = new FakeClock(1000);
  const log = new RunLog(store, "run", clock, 1000, new SecretRedactor());
  const crash = { kind: "page_crash" as const, by: "system" as const, view: "web" };
  clock.advance(700.5);
  log.stageClock({ unavailable: "measuring" });
  log.stage({ seq: 7, t: 30, ...crash });
  clock.advance(500);
  log.stageClock({ offset: 640, error: 1 });
  // Happened before the offset was known and delivered after: the log must not hold it back.
  log.stage({ seq: 8, t: 210, ...crash });
  log.conductor({ kind: "agent_text", by: "agent", text: "Now" });
  // Delivered after a later event was logged.
  log.stage({ seq: 9, t: 300, ...crash });
  await log.flush();
  expect(store.getRun("run")!.events.map((event) => [event.kind, event.t])).toEqual([
    ["stage_clock", 0],
    ["page_crash", 700],
    ["stage_clock", 700],
    ["page_crash", 850],
    ["agent_text", 1200],
    ["page_crash", 1200],
  ]);
});

/**
 * Two actors, each with a browser of its own. The run's clock reads `epoch` at the start; the stage
 * boots `boot` later and counts from there. `trip` is how long a request takes [there, back].
 */
async function parallelRun(
  options: {
    boot?: number;
    trip?: [number, number];
    health?: StageClient["health"];
    record?: ["rrweb"] | [];
    hook?: (stage: StageClient) => Promise<void>;
    minutes?: number;
    now?: () => number;
    /** The stage does not answer before this. */
    answered?: Promise<void>;
    /** Runs during the first action. Gets what the store has. */
    acting?: (committed: () => readonly RunEvent[]) => Promise<void>;
  } = {}
) {
  const { boot = 640, trip = [0, 0], record = ["rrweb"], hook, minutes } = options;
  const epoch = 1_800_000_000_000;
  const clock = new FakeClock(epoch);
  const actual: { step: string; t: number }[] = [];
  const reported: RunEvent[] = [];
  let stage!: FakeStage;
  let wake = () => {};
  class LateExecutor extends FakeExecutor {
    override async provision(...args: Parameters<FakeExecutor["provision"]>) {
      clock.advance(boot);
      return super.provision(...args);
    }
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  let { acting } = options;
  const act: ScriptedToolHandler = async (call) => {
    await settle();
    const first = acting;
    acting = undefined;
    await first?.(() => store.getRun("run")!.events);
    clock.advance(500);
    const [actor, step] = [call.args.actor, call.args.step] as [string, string];
    // What the page's recording would say, had it been read on the run's clock.
    actual.push({ step, t: clock.now() - epoch });
    stage.append({ kind: "action", by: "agent", actor, step, view: `${actor}.${actor}`, ...reply });
    // The event stream delivers it before the agent hears back.
    await settle();
    return { ok: true, data: {}, ms: 0 };
  };
  const reply = { tool: "web_click", args: {}, ok: true, ms: 0 };
  const store = new MemoryRunStore();
  const actors = ["alice", "bob"];
  const health = vi.fn<StageClient["health"]>(
    options.health ??
      (async () => {
        await options.answered;
        clock.advance(trip[0]);
        const t = clock.now() - epoch - boot;
        clock.advance(trip[1]);
        return { status: "ready", t };
      })
  );
  const deps: ConductorDeps = {
    executor: new LateExecutor(),
    placement: "local-host",
    connectStage: () => {
      const started = clock.now();
      stage = new FakeStage({ now: () => clock.now() - started });
      const append = stage.append.bind(stage);
      const history: RunEvent[] = [];
      return Object.assign(stage, {
        append: (...args: Parameters<typeof append>) => {
          const event = append(...args);
          history.push(event);
          if (event.kind === "action") reported.push(event);
          wake();
          return event;
        },
        // Like the real one, the stream stays open and delivers events as they happen.
        async *events(after: number, signal?: AbortSignal) {
          signal?.addEventListener("abort", () => wake());
          for (let next = after; ; ) {
            while (next < history.length) yield history[next++]!;
            if (signal?.aborted) return;
            await new Promise<void>((resolve) => (wake = resolve));
          }
        },
        health,
      });
    },
    leases: { acquire: () => Promise.reject(new Error("No leases")), release: async () => {} },
    runtime: {
      id: "scripted",
      start: (options) => {
        const actor = actors.find((name) => options.actor.endsWith(name))!;
        return new ScriptedRuntime(
          [1, 2].map((n) => [
            {
              kind: "tool_call",
              id: `${actor}-${n}`,
              tool: "web_click",
              args: { actor, step: `${actor}-${n}` },
            },
            { kind: "turn_end", reason: "done" },
          ]),
          act
        ).start(options);
      },
    },
    hooks: new FakeHooks(async (_, context) => {
      await hook?.(context.stage);
    }),
    store,
    clock: options.now
      ? { now: options.now, monotonic: () => clock.now() }
      : { now: () => clock.now() },
    ids: { next: () => "run" },
    target: { url: "https://app.example.test/" },
    brief: { qaMd: "Synthetic" },
    artifacts: () => ({ type: "directory", path: "stage" }),
    eventGraceMs: 0,
    retries: 0,
  };
  const plan = compile(
    parseFlow({
      key: "clock",
      name: "Clock",
      story: "Two actors at once",
      tier: "T1",
      record,
      ...(hook && { setup: [{ hook: "prepare" }] }),
      ...(minutes && { budget: { minutes } }),
      actors: Object.fromEntries(actors.map((a) => [a, { views: [a] }])),
      views: Object.fromEntries(actors.map((a) => [a, { surface: "web", start: "/" }])),
      steps: actors.flatMap((actor) =>
        [1, 2].map((n) => ({
          id: `${actor}-${n}`,
          actor,
          ...(n > 1 && { after: `${actor}-1` }),
          do: "Click",
        }))
      ),
    })
  );
  const { verdict } = await runFlow(plan, deps);
  const { run, result, events } = store.getRun("run")!;
  const logged = events.flatMap((event) =>
    event.kind === "action" ? [{ step: event.step!, t: event.t }] : []
  );
  const by = (a: { step: string }, b: { step: string }) => a.step.localeCompare(b.step);
  return {
    verdict,
    events,
    logged: logged.sort(by),
    actual: actual.sort(by),
    reported,
    health,
    took: result!.finishedAt - run.startedAt,
  };
}
const measuring = { unavailable: "measuring" };
/** Everything the log says about the stage's clock, in order. */
const clocks = (events: readonly RunEvent[]) =>
  events.flatMap((event) => (event.kind === "stage_clock" ? [event.clock] : []));

it.each([
  ["a local stage", { boot: 640 }, { offset: 640, error: 1 }],
  // Lopsided, so the measurement is 10 ms off and says it can be up to 21.
  ["a remote stage", { boot: 4200, trip: [30, 10] }, { offset: 4190, error: 21 }],
] as const)("logs both actors' steps and actions on one clock with %s", async (_, given, clock) => {
  const run = await parallelRun(given as Parameters<typeof parallelRun>[0]);
  expect(run.verdict).toBe("passed");
  expect(clocks(run.events)).toEqual([measuring, clock]);
  const wrong = clock.offset - given.boot;
  expect(Math.abs(wrong)).toBeLessThanOrEqual(clock.error);
  expect(run.logged).toHaveLength(4);
  expect(run.logged).toEqual(run.actual.map(({ step, t }) => ({ step, t: t + wrong })));
  // The recording keeps stage time, so adding the offset puts it on the logged actions.
  expect(run.reported.map((event) => event.t + clock.offset)).toEqual(
    run.events.flatMap((event) => (event.kind === "action" ? [event.t] : []))
  );
});

it("does not wait for the measurement, and says so when it did not finish", async () => {
  // Setup, steps and all take 2,640 ms; the budget is 2,700 ms.
  const budget = { minutes: 2.7 / 60 };
  const plain = await parallelRun({ ...budget, record: [] });
  expect(plain).toMatchObject({ verdict: "passed", took: 2640 });
  let answer!: (response: Awaited<ReturnType<StageClient["health"]>>) => void;
  const pending = new Promise<Parameters<typeof answer>[0]>((resolve) => (answer = resolve));
  const slow = await parallelRun({ ...budget, health: () => pending });
  expect(slow).toMatchObject({ verdict: "passed", took: plain.took });
  expect(slow.events.at(-1)!.t).toBe(plain.events.at(-1)!.t);
  const unanswered = { unavailable: "unanswered" };
  expect(clocks(slow.events)).toEqual([measuring, unanswered]);
  // It says so when the run ends, not before.
  const settled = slow.events.findIndex(
    (e) =>
      e.kind === "stage_clock" && "unavailable" in e.clock && e.clock.unavailable === "unanswered"
  );
  expect(slow.events[settled + 1]).toMatchObject({ kind: "run_phase", phase: "cleanup" });
  // Without an offset, an action counts from its arrival: on the run's clock all the same.
  expect(slow.logged).toEqual(slow.actual);
  // An answer after the run changes nothing.
  answer({ status: "ready", t: 0 });
  await pending;
  expect(clocks(slow.events)).toEqual([measuring, unanswered]);
  const failing = await parallelRun({ health: () => Promise.reject(new Error("Unavailable")) });
  expect(failing).toMatchObject({ verdict: "passed", took: plain.took });
  expect(clocks(failing.events)).toEqual([measuring, unanswered]);
  const lopsided = await parallelRun({ trip: [260, 10] });
  expect(lopsided.verdict).toBe("passed");
  expect(clocks(lopsided.events)).toEqual([measuring, { unavailable: "imprecise" }]);
});

it("keeps the budget's own edge where it was", async () => {
  const never = () => new Promise<never>(() => {});
  for (const [ms, verdict] of [
    [2641, "passed"],
    [2640, "error"],
  ] as const)
    for (const options of [{ record: [] as [] }, {}, { health: never }])
      expect((await parallelRun({ minutes: ms / 60_000, ...options })).verdict).toBe(verdict);
});

it("measures only runs that record, including those a hook records", async () => {
  const none = await parallelRun({ record: [] });
  expect(none.health).not.toHaveBeenCalled();
  expect(clocks(none.events)).toEqual([]);
  expect(none.logged).toEqual(none.actual);
  const hooked = await parallelRun({
    record: [],
    hook: async (stage) => {
      const view = { actor: "alice", view: "extra", type: "page" as const };
      await stage.openView({ ...view, url: "https://app.example.test/" });
      await stage.recordStart({ views: ["extra"] });
      await stage.recordStop({ views: ["extra"] });
    },
  });
  expect(hooked.verdict).toBe("passed");
  expect(clocks(hooked.events)).toEqual([measuring, { offset: 640, error: 1 }]);
});

it("times a run by a clock nobody can set back", async () => {
  // The system time is set back by 399 ms again and again; only Unix times may show it.
  let read = 0;
  const run = await parallelRun({
    trip: [20, 20],
    now: () => 1_800_000_000_000 - 399 * read++,
  });
  expect(clocks(run.events)).toEqual([measuring, { offset: 640, error: 21 }]);
  expect(run.logged).toEqual(run.actual);
});

it("logs the result as soon as there is one, in the middle of a phase", async () => {
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const seen: unknown[] = [];
  const run = await parallelRun({
    trip: [1, 1],
    // The stage answers while the steps are running, after the phase started.
    answered,
    acting: async (committed) => {
      seen.push(clocks(committed()).at(-1));
      answer();
      await new Promise((resolve) => setImmediate(resolve));
      seen.push(clocks(committed()).at(-1));
    },
  });
  expect(run.verdict).toBe("passed");
  const found = { offset: 640, error: 2 };
  // Whoever reads the log during the first action already finds it when that action ends.
  expect(seen).toEqual([measuring, found]);
  expect(clocks(run.events)).toEqual([measuring, found]);
  const kinds = run.events.map((e) => (e.kind === "run_phase" ? e.phase : e.kind));
  const at = kinds.lastIndexOf("stage_clock");
  expect(at).toBeGreaterThan(kinds.indexOf("running"));
  expect(at).toBeLessThan(kinds.indexOf("cleanup"));
});

it("accepts an offset with its error, or why there is none", () => {
  const event = { seq: 1, t: 0, by: "conductor", kind: "stage_clock" };
  for (const clock of [
    { offset: 0, error: 1 },
    measuring,
    { unavailable: "imprecise" },
    { unavailable: "unanswered" },
  ])
    expect(runEventSchema.parse({ ...event, clock })).toEqual({ ...event, clock });
  // Nothing between knowing and not knowing.
  for (const clock of [undefined, {}, { offset: 1 }, { offset: 1, error: 1, ...measuring }])
    expect(runEventSchema.safeParse({ ...event, clock }).success).toBe(false);
});
