import { afterEach, expect, it, vi } from "vitest";
import { compile } from "./compile";
import { runFlow, type ConductorDeps } from "./conductor";
import { parseFlow } from "./flow";
import type { StageClient } from "./ports";
import { runEventSchema, stageClockOffset, type RunEvent } from "./protocol";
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
  expect(await stage.measure()).toEqual({ offset: 641, error: 4 });
  expect(stage.health).toHaveBeenCalledOnce();
});

it("trusts the fastest of several slow round trips", async () => {
  // Connecting makes the first one slow and lopsided.
  const stage = reached(5000, [
    [300, 40],
    [45, 45],
    [40, 70],
    [30, 34],
    [90, 20],
  ]);
  expect(await stage.measure()).toEqual({ offset: 5002, error: 32 });
  expect(stage.health).toHaveBeenCalledTimes(5);
});

it("does not hold up the run for a very slow stage", async () => {
  const stage = reached(100, [[1500, 1500]]);
  expect(await stage.measure()).toEqual({ offset: 100, error: 1500 });
  expect(stage.health).toHaveBeenCalledOnce();
});

it("measures a stage that started before the run", async () => {
  const measured = await measureStageClock(
    { health: async () => ({ status: "ready", t: 90_000 }) },
    () => 200,
    running
  );
  expect(measured).toEqual({ offset: -89_800, error: 0 });
});

it("keeps what it has when a later round trip fails or the run's clock is set back", async () => {
  const times = [0, 0, 0, 60, 60, 60, 20, 20, 20];
  const answers = [30, 90, 100];
  const measured = await measureStageClock(
    {
      health: async () => {
        const t = answers.shift();
        if (t === undefined || answers.length === 0) throw new Error("Connection lost");
        return { status: "ready", t };
      },
    },
    () => times.shift()!,
    running
  );
  expect(measured).toEqual({ offset: 0, error: 30 });
  const failing = { health: () => Promise.reject(new Error("Unavailable")) };
  expect(await measureStageClock(failing, () => 0, running)).toBeUndefined();
});

it("puts what the stage reports on the run's clock, whoever logs it", async () => {
  const store = new MemoryRunStore();
  await store.createRun({ id: "run", flow: "fake", startedAt: 1000 });
  const clock = new FakeClock(1000);
  const log = new RunLog(store, "run", clock, 1000, new SecretRedactor());
  log.stageOffset = 640;
  const fired = {
    kind: "together_fired" as const,
    by: "conductor" as const,
    barrier: "b",
    maxSkewMs: 0,
    actions: [
      { actor: "a", step: "s", tool: "send", startedAt: 100, ok: true },
      { actor: "b", step: "t", tool: "send", ok: false },
    ],
  };
  log.stage({ seq: 7, t: 110, ...fired });
  clock.advance(800);
  log.conductor(fired);
  // Reported at 850 on the run's clock but delivered later, or before the run started.
  log.stage({ seq: 8, t: 210, kind: "page_crash", by: "system", view: "web" });
  log.stageOffset = -5000;
  log.stage({ seq: 9, t: 100, ...fired });
  await log.flush();
  const events = store.getRun("run")!.events;
  expect(events.map((event) => event.t)).toEqual([750, 800, 850, 850]);
  expect(
    events.flatMap((event) =>
      event.kind === "together_fired" ? event.actions.map((action) => action.startedAt) : []
    )
  ).toEqual([740, undefined, 740, undefined, 0, undefined]);
});

/**
 * Two actors, each with a browser of its own. The run's clock reads `epoch` at the start; the stage
 * boots `boot` later and counts from there. Every request takes `trip` each way.
 */
async function parallelRun({ boot = 640, trip = 0, health = true } = {}) {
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
  const act: ScriptedToolHandler = async (call) => {
    clock.advance(500);
    const [actor, step] = [call.args.actor, call.args.step] as [string, string];
    // What the page's recording would say, had it been read on the run's clock.
    actual.push({ step, t: clock.now() - epoch });
    stage.append({ kind: "action", by: "agent", actor, step, view: `${actor}.${actor}`, ...reply });
    // The event stream delivers it before the agent hears back.
    await new Promise((resolve) => setImmediate(resolve));
    return { ok: true, data: {}, ms: 0 };
  };
  const reply = { tool: "web_click", args: {}, ok: true, ms: 0 };
  const store = new MemoryRunStore();
  const actors = ["alice", "bob"];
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
        health: async (): ReturnType<StageClient["health"]> => {
          if (!health) throw new Error("Unavailable");
          clock.advance(trip);
          const t = clock.now() - started;
          clock.advance(trip);
          return { status: "ready", t };
        },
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
    hooks: new FakeHooks(),
    store,
    clock,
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
      record: ["rrweb"],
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
  expect(verdict).toBe("passed");
  const events = store.getRun("run")!.events;
  const logged = events.flatMap((event) =>
    event.kind === "action" ? [{ step: event.step!, t: event.t }] : []
  );
  const by = (a: { step: string }, b: { step: string }) => a.step.localeCompare(b.step);
  return { events, logged: logged.sort(by), actual: actual.sort(by), reported };
}
const actionTime = (event: RunEvent) => (event.kind === "action" ? [event.t] : []);
const measuredPhases = (events: readonly RunEvent[]) =>
  events.filter((event) => event.kind === "run_phase" && event.stageClock);

it.each([
  ["a local stage", { boot: 640, trip: 0 }, 640],
  ["a remote stage", { boot: 4200, trip: 40 }, 4200],
])("logs both actors' steps and actions on one clock with %s", async (_, options, offset) => {
  const { events, logged, actual, reported } = await parallelRun(options);
  // The recording keeps stage time; the log says how to get from there to its own.
  expect(stageClockOffset(events)).toBe(offset);
  expect(measuredPhases(events)).toMatchObject([
    { phase: "leasing", stageClock: { offset, error: options.trip } },
  ]);
  expect(logged).toHaveLength(4);
  expect(logged).toEqual(actual);
  expect(reported.map((event) => event.t + offset)).toEqual(events.flatMap(actionTime));
  // Each step's chapter starts before its own action, by no more than the time that passed.
  for (const event of events)
    if (event.kind === "step_started") {
      const action = actual.find((a) => a.step === event.step)!;
      expect(action.t - event.t).toBeGreaterThanOrEqual(500);
      expect(action.t - event.t).toBeLessThanOrEqual(1000);
    }
});

it("runs on without a measurement when the stage does not answer, and does not claim one", async () => {
  const unanswered = await parallelRun({ health: false });
  expect(stageClockOffset(unanswered.events)).toBeNull();
  expect(measuredPhases(unanswered.events)).toEqual([]);
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("Timed out")));
  expect(stageClockOffset((await parallelRun()).events)).toBeNull();
});

it("reads run logs written before the measurement", () => {
  const old = { seq: 1, t: 0, by: "conductor", kind: "run_phase", phase: "leasing" };
  const event = runEventSchema.parse(old);
  expect(event).toEqual(old);
  expect(stageClockOffset([event])).toBeNull();
  expect(
    stageClockOffset([event, { ...event, stageClock: { offset: 0, error: 1 } } as RunEvent])
  ).toBe(0);
});
