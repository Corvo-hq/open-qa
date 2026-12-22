import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AgentRuntime, AgentSession } from "@corvo/qa-engine";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { FileRunStore } from "./adapters/file-run-store";
import { explore } from "./explore";

const mocks = vi.hoisted(() => ({
  options: vi.fn(),
  dispose: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  flush: vi.fn(),
  events: vi.fn(),
}));
vi.mock("./local-host-executor", () => ({
  LocalHostExecutor: class {
    constructor(options: unknown) {
      mocks.options(options);
    }
    async provision() {
      return {
        endpoint: "http://stage.invalid",
        actorTokens: { explorer: "fake-actor-token" },
        conductorToken: "fake-conductor-token",
        asyncDispose: mocks.dispose,
      };
    }
  },
}));
vi.mock("./http-stage-client", () => ({
  HttpStageClient: class {
    openView = mocks.open;
    closeView = mocks.close;
    setStep = vi.fn();
    recordStart = mocks.start;
    recordStop = mocks.stop;
    flushArtifacts = mocks.flush;
    events = mocks.events;
  },
}));

let root: string, log: RunEvent[];
const finding: RunEvent = {
  kind: "action",
  actor: "explorer",
  by: "agent",
  view: "page",
  seq: 1,
  t: 1,
  ok: true,
  ms: 0,
  tool: "report_finding",
  args: {
    view: "page",
    title: "Missing label",
    severity: "low",
    category: "content",
    description: "Empty label",
    expected: "Readable label",
    reproductionSteps: ["Open page"],
  },
};
function idle(signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}
const runtime = (turn: AgentSession["turn"], close = async () => {}): AgentRuntime => ({
  id: "mock",
  async start() {
    return { turn, close };
  },
});
const options = () => ({ root, charter: "Inspect help" });
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.dispose.mockResolvedValue(undefined);
  mocks.close.mockResolvedValue(undefined);
  mocks.stop.mockResolvedValue(undefined);
  root = await mkdtemp(join(tmpdir(), "explore-lifecycle-"));
  log = [];
  await writeFile(
    join(root, "config.yaml"),
    JSON.stringify({ targets: { local: { url: "https://example.test", allow: ["example.test"] } } })
  );
  mocks.events.mockImplementation(async function* (_: number, signal: AbortSignal) {
    yield* log;
    await idle(signal);
  });
  mocks.flush.mockImplementation(async ({ destination: { path } }) => {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "events.ndjson"), log.map((e) => JSON.stringify(e) + "\n").join(""));
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it("preserves live findings after cancellation even if the stage disappears and close hangs", async () => {
  log.push(finding);
  const cancel = new AbortController();
  const store = new FileRunStore(root);
  mocks.flush.mockRejectedValue(new Error("Stage disappeared"));
  const report = await explore(undefined, {
    ...options(),
    signal: cancel.signal,
    runtime: runtime(
      async function* () {
        await vi.waitFor(async () => {
          const [r] = await store.listRuns();
          expect(await store.readEvents(r!.run.id)).toHaveLength(1);
        });
        cancel.abort();
        yield { kind: "turn_end", reason: "error" };
      },
      () => new Promise(() => {})
    ),
  });
  expect(report.stop).toBe("canceled");
  expect((await store.getRun(report.runId))?.exploration?.warnings).toEqual(
    expect.arrayContaining([expect.stringContaining("Stage disappeared")])
  );
  expect(report.findings[0]?.title).toBe("Missing label");
  expect((await store.getRun(report.runId))?.run.metadata?.artifactScan).toMatchObject({
    status: "passed",
  });
  expect(mocks.dispose).toHaveBeenCalledOnce();
}, 15000);

it("stops a never-ending agent at the action limit after the reserved reporting window", async () => {
  log.push(finding);
  const report = await explore(undefined, {
    ...options(),
    steps: 1,
    runtime: runtime(async function* (_, signal) {
      await idle(signal);
      yield { kind: "turn_end", reason: "done" };
    }),
  });
  expect(report.stop).toBe("steps");
}, 10000);

it("returns time if the deadline interrupts recording startup and cleanup cannot flush", async () => {
  mocks.start.mockImplementation(async (_: unknown, signal: AbortSignal) => {
    await idle(signal);
    signal.throwIfAborted();
  });
  mocks.flush.mockRejectedValue(new Error("No recording"));
  const report = await explore(undefined, {
    ...options(),
    minutes: 0.002,
    runtime: runtime(async function* () {
      yield { kind: "turn_end", reason: "blocked" };
    }),
  });
  expect(report.stop).toBe("time");
  expect(mocks.stop).toHaveBeenCalledOnce();
});

it("persists agent errors as an interrupted exploration", async () => {
  await expect(
    explore(undefined, {
      ...options(),
      runtime: runtime(async function* () {
        yield { kind: "turn_end", reason: "blocked" };
      }),
    })
  ).rejects.toThrow("blocked");
  expect((await new FileRunStore(root).listRuns())[0]?.exploration?.stop).toBe("error");
});

it("passes the selected model, metered cap and access and records measured usage", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-api-only");
  vi.stubEnv("QA_CF_ACCESS_CLIENT_ID", "fake-client-id");
  vi.stubEnv("QA_CF_ACCESS_CLIENT_SECRET", "fake-client-secret");
  await writeFile(
    join(root, "config.yaml"),
    JSON.stringify({
      targets: {
        local: { url: "https://example.test", allow: ["example.test"], access: "cloudflare" },
      },
    })
  );
  const start = vi.fn(async () => ({
    close: async () => {},
    async *turn() {
      yield { kind: "usage" as const, inputTokens: 11, outputTokens: 3, costUsd: 0.06 };
      throw new Error("Exceeded cap");
    },
  }));
  const report = await explore(undefined, {
    ...options(),
    usd: 0.05,
    model: "fixture",
    modelAccess: "env",
    runtime: { id: "mock", start },
  });
  expect(mocks.options).toHaveBeenCalledWith(
    expect.objectContaining({
      redactions: expect.arrayContaining(["fake-client-secret"]),
      page: expect.objectContaining({
        accessHeaders: expect.objectContaining({
          origin: "https://example.test",
          headers: expect.objectContaining({ "cf-access-client-secret": "fake-client-secret" }),
        }),
      }),
    })
  );
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      model: "fixture",
      maxBudgetUsd: 0.05,
      access: { mode: "env", env: expect.objectContaining({ ANTHROPIC_API_KEY: "fake-api-only" }) },
    }),
    expect.any(AbortSignal)
  );
  expect(report.stop).toBe("usd");
  expect(await new FileRunStore(root).readEvents(report.runId)).toContainEqual(
    expect.objectContaining({ kind: "usage", costUsd: 0.06, inputTokens: 11, billing: "metered" })
  );
});

it.each([true, false])(
  "reopens a crashed view and refuses completed if recovery fails (%s)",
  async (success) => {
    log.push({ kind: "page_crash", by: "system", view: "page", seq: 1, t: 1 });
    mocks.open
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {
        if (!success) throw new Error("Reopen failed");
        log.push({
          kind: "view_opened",
          by: "conductor",
          actor: "explorer",
          view: "page",
          type: "page",
          url: "https://example.test/",
          seq: 2,
          t: 2,
        });
      });
    const task = explore(undefined, {
      ...options(),
      runtime: runtime(async function* () {
        await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledTimes(2));
        yield { kind: "turn_end", reason: "done" };
      }),
    });
    if (success) expect((await task).stop).toBe("completed");
    else await expect(task).rejects.toThrow("Reopen failed");
    expect(mocks.close).toHaveBeenCalledWith({ view: "page" }, expect.any(AbortSignal));
  }
);

it("records the runtime dollar-cap stop even when its final cost rounds below the cap", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "fake-api-only");
  const report = await explore(undefined, {
    ...options(),
    usd: 0.1,
    modelAccess: "env",
    runtime: runtime(async function* () {
      yield { kind: "usage", inputTokens: 3, outputTokens: 1, costUsd: 0.099 };
      yield { kind: "turn_end", reason: "budget", message: "Budget exhausted" };
    }),
  });
  expect(report.stop).toBe("usd");
});

it("retains completed when a custom runtime never finishes closing", async () => {
  const report = await explore(undefined, {
    ...options(),
    runtime: runtime(
      async function* () {
        yield { kind: "turn_end", reason: "done" };
      },
      () => new Promise(() => {})
    ),
  });
  expect(report.stop).toBe("completed");
  expect(report.warnings).toEqual(
    expect.arrayContaining([expect.stringContaining("Exploration agent cleanup did not finish.")])
  );
}, 15000);

it("preserves the agent failure when an artifact also fails its scan", async () => {
  vi.stubEnv("ANTHROPIC_API_KEY", "synthetic-scan-marker");
  mocks.flush.mockImplementation(async ({ destination: { path } }) => {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "diagnostic.txt"), "synthetic-scan-marker");
  });
  await expect(
    explore(undefined, {
      ...options(),
      modelAccess: "env",
      runtime: runtime(async function* () {
        yield { kind: "turn_end", reason: "blocked" };
      }),
    })
  ).rejects.toThrow("blocked");
  expect((await new FileRunStore(root).listRuns())[0]?.run.metadata?.artifactScan).toMatchObject({
    status: "secret-leak",
  });
});

it("does not classify a runtime turn limit as dollar exhaustion without a dollar cap", async () => {
  await expect(
    explore(undefined, {
      ...options(),
      runtime: runtime(async function* () {
        yield { kind: "turn_end", reason: "budget" };
      }),
    })
  ).rejects.toThrow("Exploration agent stopped: budget");
  expect((await new FileRunStore(root).listRuns())[0]?.exploration?.stop).toBe("error");
});

it("uses project model defaults and project env credentials for the exploration actor", async () => {
  await writeFile(
    join(root, "config.yaml"),
    JSON.stringify({
      defaults: {
        modelSettings: {
          provider: "openai",
          auth: "api-key",
          model: "gpt-fixture",
          keyEnv: "TEST_PROJECT_KEY",
        },
      },
      targets: { local: { url: "https://example.test", allow: ["example.test"] } },
    })
  );
  await writeFile(join(root, ".env"), "TEST_PROJECT_KEY=sk-fake-project-key\n", { mode: 0o600 });
  const start = vi.fn(async () => ({
    close: async () => {},
    async *turn() {
      yield { kind: "turn_end" as const, reason: "done" as const };
    },
  }));
  const report = await explore(undefined, { ...options(), runtime: { id: "mock", start } });
  expect(report.stop).toBe("completed");
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      model: "gpt-fixture",
      access: { mode: "env", env: { OPENAI_API_KEY: "sk-fake-project-key" } },
    }),
    expect.any(AbortSignal)
  );
});

it("passes an explicit model through to an injected runtime without project env files", async () => {
  const start = vi.fn(async () => ({
    async close() {},
    async *turn() {
      yield { kind: "turn_end" as const, reason: "done" as const };
    },
  }));
  const result = await explore(undefined, {
    ...options(),
    model: "gpt-5.4",
    runtime: { id: "custom", start },
  });
  expect(result.stop).toBe("completed");
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ model: "gpt-5.4" }),
    expect.any(AbortSignal)
  );
});

it("rejects an unpriced Codex cap before provisioning and completes an uncapped turn", async () => {
  vi.stubEnv("QA_MODEL_PROVIDER", "openai");
  vi.stubEnv("OPENAI_API_KEY", "sk-test-fixture");
  const args = {
    ...options(),
    modelAccess: "env" as const,
    runtime: runtime(async function* () {
      yield { kind: "usage", inputTokens: 3, outputTokens: 1 };
      yield { kind: "turn_end", reason: "done" };
    }),
  };
  await expect(explore(undefined, { ...args, runtime: undefined, usd: 0.1 })).rejects.toThrow(
    "Codex does not report prices"
  );
  expect(mocks.options).not.toHaveBeenCalled();
  const priced = await explore(undefined, {
    ...args,
    usd: 0.1,
    runtime: runtime(async function* () {
      yield { kind: "usage", inputTokens: 1, outputTokens: 2, costUsd: 0.02 };
      yield { kind: "turn_end", reason: "done" };
    }),
  });
  expect(priced.stop).toBe("completed");
  const result = await explore(undefined, args);
  expect(result.stop).toBe("completed");
  expect(await new FileRunStore(root).readEvents(result.runId)).toContainEqual(
    expect.objectContaining({ kind: "usage", costUnknown: true })
  );
});

it("stops with a pricing error if a capped runtime unexpectedly omits usage cost", async () => {
  await expect(
    explore(undefined, {
      ...options(),
      modelAccess: "env",
      usd: 0.1,
      runtime: runtime(async function* () {
        yield { kind: "usage", inputTokens: 1, outputTokens: 2 };
        yield { kind: "turn_end", reason: "done" };
      }),
    })
  ).rejects.toThrow("cannot enforce its USD budget");
  expect((await new FileRunStore(root).listRuns())[0]?.exploration?.stop).toBe("error");
});

it("preserves the runtime exit reason after its final unpriced usage sample", async () => {
  await expect(
    explore(undefined, {
      ...options(),
      modelAccess: "env",
      usd: 0.1,
      runtime: runtime(async function* () {
        yield { kind: "usage", inputTokens: 0, outputTokens: 0 };
        yield { kind: "turn_end", reason: "error", message: "Claude Code exited (code 1)" };
      }),
    })
  ).rejects.toThrow("Claude Code exited (code 1)");
});
