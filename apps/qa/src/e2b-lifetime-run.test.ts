import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { compile, parseFlow, type Reviewer } from "@corvo/qa-engine";
import { FakeStage, MemoryRunStore, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { createEngine } from "./engine";
import { HttpStageClient } from "./http-stage-client";
import { E2bExecutor } from "./adapters/e2b-executor";
import { attachE2bArtifacts } from "./adapters/e2b-artifacts";

afterEach(() => vi.useRealTimers());
it("keeps the VM through two review batches, teardown, export and download after work and review near their shared budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-e2b-lifetime-"));
  vi.useFakeTimers();
  const pauses = [59_000, 65_000, 65_000, 60_000, 5_000, 5_000].map((ms) => {
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    return { ms, started, ready };
  });
  let pauseIndex = 0;
  const sleep = (ms: number) => {
    const pause = pauses[pauseIndex++];
    if (!pause || pause.ms !== ms) throw new Error("Unexpected fixture pause");
    const waiting = new Promise<void>((resolve) => setTimeout(resolve, ms));
    pause.ready();
    return waiting;
  };
  const order: string[] = [];
  let alive = true;
  let ttl: ReturnType<typeof setTimeout>;
  const setTimeoutMs = vi.fn(async (ms: number) => {
    clearTimeout(ttl);
    ttl = setTimeout(() => {
      alive = false;
    }, ms);
  });
  const sandbox = {
    id: "sandbox",
    endpoint: "https://fake-stage.invalid",
    start: vi.fn(async () => {}),
    setTimeout: setTimeoutMs,
    read: vi.fn(async () => {
      order.push("download");
      await sleep(5_000);
      if (!alive) throw new Error("Provider TTL expired before download");
      return new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(Buffer.from("{}"));
          c.close();
        },
      });
    }),
    kill: vi.fn(async () => {
      order.push("kill");
      alive = false;
      clearTimeout(ttl);
    }),
  };
  const stage = new FakeStage({ now: Date.now });
  const executor = new E2bExecutor({
    client: {
      create: async (_template, options) => {
        await setTimeoutMs(options.timeoutMs);
        return sandbox;
      },
      async *list() {},
      kill: vi.fn(),
    },
    projectId: "project",
    batchId: "batch",
    imageTag: "a".repeat(20),
    budgetMs: 192_000,
    health: (_handle, signal) => stage.health(signal),
  });
  const reviewer: Reviewer = {
    evaluate: vi.fn<Reviewer["evaluate"]>(async () => {
      order.push("review");
      await sleep(65_000);
      return { status: "completed", reason: "Checked", checks: [], findings: [] };
    }),
  };
  const runtime = new ScriptedRuntime(
    Array.from({ length: 33 }, () => [{ kind: "turn_end" as const, reason: "done" as const }])
  );
  const start = runtime.start.bind(runtime);
  runtime.start = async (options, signal) => {
    await sleep(59_000);
    return start(options, signal);
  };
  const plan = compile(
    parseFlow({
      key: "lifetime",
      name: "Lifetime",
      story: "Keep complete recordings",
      tier: "T2",
      budget: { minutes: 3.2 },
      actors: { visitor: { views: ["web"] } },
      views: { web: { surface: "web" } },
      record: ["rrweb"],
      teardown: [{ hook: "workspace.reset" }],
      steps: Array.from({ length: 33 }, (_, i) => ({ id: `step${i}`, do: "Finish" })),
    })
  );
  const engine = createEngine({
    root,
    executor,
    placement: "e2b",
    runtime,
    reviewer,
    reviewerConfig: { timeoutMs: 70_000 },
    target: { url: "https://example.test" },
    brief: { qaMd: "" },
    runStore: new MemoryRunStore(),
    retries: 0,
    replay: "off",
    replayCache: {
      history: async () => [],
      latest: async () => undefined,
      pending: async () => [],
      append: async () => {
        throw new Error("No cache writes expected");
      },
    },
    hooks: {
      run: async () => {
        order.push("teardown");
        await sleep(60_000);
      },
    },
    connectStage: (handle) => {
      const client = new HttpStageClient(handle);
      client.flushArtifacts = async () => {
        order.push("export");
        await sleep(5_000);
        if (!alive) throw new Error("Provider TTL expired before export");
        return {
          artifacts: [{ path: "manifest.json", bytes: 2, contentType: "application/json" }],
        };
      };
      stage.flushArtifacts = attachE2bArtifacts(client, sandbox).flushArtifacts;
      return stage;
    },
  });
  try {
    const running = engine.run(plan);
    // Advance only once each fixture delay is scheduled. Real artifact I/O must
    // settle with the fake clock paused rather than exhaust a fixed tick loop.
    for (const pause of pauses) {
      await Promise.race([
        pause.started,
        running.then(() => {
          throw new Error("Run finished before the expected fixture pause");
        }),
      ]);
      await vi.advanceTimersByTimeAsync(pause.ms);
    }
    const result = await running;
    expect(result.verdict, JSON.stringify({ result, order })).toBe("passed");
    expect(result.runs[0].cleanupErrors).toEqual([]);
    expect(reviewer.evaluate).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["review", "review", "teardown", "export", "download", "kill"]);
    expect(await readFile(join(root, "runs", result.runId, "stage", "manifest.json"), "utf8")).toBe(
      "{}"
    );
    expect(sandbox.kill).toHaveBeenCalledOnce();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
