import { expectKinds, expectSchema, type ExpectInput, type ExpectSpec } from "./flow";
import type { ExecutionLane } from "./execution-plan";
import type { JsonObject, ToolResult } from "./protocol";

type Expectations = { [E in ExpectInput as keyof E & string]: E[keyof E] };
type Kind = keyof Expectations;
type Surface = Kind extends `${infer S}.${string}` ? S : never;
export type ProgramExpect<A extends string = string> = {
  [S in Surface]: {
    [K in Extract<Kind, `${S}.${string}`> as K extends `${S}.${infer Name}` ? Name : never]: (
      params: Expectations[K] & { actor?: A }
    ) => Promise<void>;
  };
};
export interface ProgramActor {
  tool(name: string, args: JsonObject): Promise<ToolResult>;
  do(instruction: string): Promise<void>;
}
export interface TogetherCall<A extends string = string> {
  actor: A;
  tool: string;
  args: JsonObject;
}
export type ProgramContext<A extends string = string> = Record<A, ProgramActor> & {
  expect: ProgramExpect<A>;
  together(calls: TogetherCall<A>[]): Promise<ToolResult[]>;
  signal: AbortSignal;
};
export type ProgramRun = (context: ProgramContext) => Promise<void>;

export class ProgramStepError extends Error {}
export class ProgramToolError extends ProgramStepError {
  constructor(public readonly result: Extract<ToolResult, { ok: false }>) {
    super(`Tool failed: ${result.error.code}: ${result.error.message}`);
  }
}
function checkToolResult(result: ToolResult): ToolResult {
  if (!result.ok) throw new ProgramToolError(result);
  return result;
}
export interface ProgramStep {
  do?: string;
  expect?: ExpectSpec[];
  within?: string;
}
export interface ProgramHost {
  signal: AbortSignal;
  lanes: readonly ExecutionLane[];
  views: Record<string, { surface: string }>;
  step<T>(
    actor: string,
    spec: ProgramStep,
    operation?: (signal: AbortSignal) => Promise<T>
  ): Promise<T>;
  tools(calls: TogetherCall[], signal: AbortSignal): Promise<ToolResult[]>;
}

// Same-actor calls queue even when user code puts them in Promise.all. Different actors
// remain independent. Observe every promise, including accidentally unawaited calls.
export async function executeProgram(run: ProgramRun, host: ProgramHost): Promise<void> {
  const queues = new Map<string, Promise<unknown>>();
  const pending: Promise<unknown>[] = [];
  const failures: unknown[] = [];
  let closed = false;
  function enqueue<T>(actor: string, work: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error("Program flow has already returned"));
    if (!host.lanes.some((lane) => lane.actor === actor))
      throw new Error(`Unknown program actor ${actor}`);
    const task = (queues.get(actor) ?? Promise.resolve()).then(() => {
      host.signal.throwIfAborted();
      if (failures.length) throw failures[0];
      return work();
    });
    queues.set(actor, task);
    pending.push(task);
    void task.catch((error: unknown) => {
      failures.push(error);
    });
    return task;
  }
  const actors = Object.fromEntries(
    host.lanes.map(({ actor }) => [
      actor,
      {
        tool: (tool: string, args: JsonObject) => {
          let result: ToolResult | undefined;
          const task = enqueue(actor, () =>
            host.step(actor, { expect: [] }, async (signal) => {
              result = (await host.tools([{ actor, tool, args }], signal))[0]!;
              return checkToolResult(result);
            })
          ).catch((error: unknown) => {
            // Only return this call's negative result. A queued call inherits the
            // rejection but must not appear to have executed the failed tool.
            if (error instanceof ProgramToolError && error.result === result) return error.result;
            throw error;
          });
          void task.catch(() => {});
          return task;
        },
        do: (instruction: string) =>
          enqueue(actor, () => host.step<void>(actor, { do: instruction })),
      } satisfies ProgramActor,
    ])
  );
  const expectations: Record<string, Record<string, unknown>> = {};
  for (const kind of expectKinds) {
    const [surface, name] = kind.split(".") as [string, string];
    (expectations[surface] ??= {})[name] = (input: Record<string, unknown>) => {
      const { actor: requested, ...params } = input;
      if ((kind === "web.trace" || kind === "web.network") && params.scope === undefined)
        params.scope = "view";
      const candidates = host.lanes.filter((lane) =>
        requested !== undefined
          ? lane.actor === requested
          : typeof params.view === "string"
            ? lane.views.includes(params.view)
            : ["http", "db", "logs", "github"].includes(surface) ||
              lane.views.some((view) =>
                (surface === "web" ? ["web", "testapp"] : [surface]).includes(
                  host.views[view]!.surface
                )
              )
      );
      if (candidates.length !== 1)
        throw new Error(`Expectation ${kind} requires an explicit actor`);
      return enqueue(candidates[0]!.actor, () =>
        host.step<void>(candidates[0]!.actor, {
          expect: [expectSchema.parse({ [kind]: params })],
          ...(typeof params.within === "string" ? { within: params.within } : {}),
        })
      );
    };
  }
  const context = Object.assign(Object.create(null), actors, {
    expect: expectations,
    signal: host.signal,
    together(calls: TogetherCall[]) {
      if (
        !calls.length ||
        calls.length > 32 ||
        new Set(calls.map((call) => call.actor)).size !== calls.length
      )
        throw new Error("together requires 1–32 calls with distinct actors");
      for (const call of calls)
        if (!host.lanes.some((lane) => lane.actor === call.actor))
          throw new Error(`Unknown program actor ${call.actor}`);
      // Every participant enters its trusted step before the shared dispatch is released.
      let armed = 0;
      let fire!: () => void;
      let cancel!: (reason: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => {
        fire = resolve;
        cancel = reject;
      });
      let batch: Promise<ToolResult[]> | undefined;
      const tasks = calls.map((call, index) =>
        enqueue(call.actor, () =>
          host.step(call.actor, { expect: [] }, async (signal) => {
            if (++armed === calls.length) fire();
            await ready;
            signal.throwIfAborted();
            batch ??= host.tools(calls, signal);
            return checkToolResult((await batch)[index]!);
          })
        )
      );
      for (const task of tasks) void task.catch(cancel);
      const combined = Promise.all(tasks);
      void combined.catch(() => {});
      return combined;
    },
  }) as ProgramContext;
  let thrown: unknown;
  let didThrow = false;
  try {
    await run(context);
  } catch (error) {
    didThrow = true;
    thrown = error;
  } finally {
    closed = true;
    await Promise.allSettled(pending);
  }
  if (didThrow) throw thrown;
  if (failures.length) throw failures[0];
}
