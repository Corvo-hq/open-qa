import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { stageEnvironment } from "../stage-environment";
import { expect, it, vi } from "vitest";
import { executorContract } from "@corvo/qa-engine/testing";
import { E2bExecutor } from "./e2b-executor";
import type { QaE2bClient } from "./e2b-client";

const spec = { runId: "run_test", placement: "e2b" as const, actors: ["alice", "bob"] };
const options = {
  projectId: "qa-project",
  batchId: "batch_test",
  imageTag: "a".repeat(20),
  budgetMs: 60000,
};
function fixture(extra = {}) {
  const kill = vi.fn(async () => {});
  const start = vi.fn(async () => {});
  const sandbox = {
    id: "sandbox-test",
    endpoint: "https://4101-sandbox-test.e2b.app",
    start,
    setTimeout: vi.fn(async () => {}),
    read: vi.fn(),
    kill,
  };
  const client: QaE2bClient = { create: vi.fn(async () => sandbox), async *list() {}, kill };
  const health = vi.fn(async () => ({
    status: "ready" as const,
    t: 0,
    capabilities: { surfaces: [], recording: [], levels: [] },
  }));
  const executor = new E2bExecutor({ ...options, client, health, ...extra });
  return { executor, client, sandbox, kill, start, health };
}
it("passes the same executor contract as local-host", async () => {
  const f = fixture();
  await executorContract(f.executor, spec, {
    disposed: async () => f.kill.mock.calls.length === 1,
    unsupportedSpec: { ...spec, placement: "local-host" },
  });
});
it("pins template, bounds lifetime and marks QA ownership without credentials", async () => {
  const f = fixture();
  const handle = await f.executor.provision(spec);
  expect(f.client.create).toHaveBeenCalledWith(
    "open-qa-stage-s:" + options.imageTag,
    expect.objectContaining({
      timeoutMs: 120000,
      metadata: expect.objectContaining({
        owner: "open-qa",
        projectId: options.projectId,
        runId: spec.runId,
        batchId: options.batchId,
      }),
    })
  );
  const config = f.start.mock.calls[0] as unknown as [Record<string, unknown>, boolean];
  expect(config[0]).toMatchObject({
    host: "0.0.0.0",
    port: 4101,
    conductorToken: handle.conductorToken,
    actorTokens: handle.actorTokens,
  });
  expect(JSON.stringify(vi.mocked(f.client.create).mock.calls)).not.toContain(
    handle.conductorToken
  );
  await handle.asyncDispose();
});
it("starts a virtual desktop and selects size by view count", async () => {
  const f = fixture();
  const handle = await f.executor.provision({
    ...spec,
    views: [{ surface: "desktop" }, { surface: "web" }],
  });
  expect(f.start).toHaveBeenCalledWith(
    expect.objectContaining({ headed: true }),
    true,
    expect.any(AbortSignal)
  );
  expect(vi.mocked(f.client.create).mock.calls[0][0]).toBe("open-qa-stage-m:" + options.imageTag);
  await handle.asyncDispose();
});
it("cleans up on startup errors without leaking provider messages", async () => {
  const f = fixture();
  f.start.mockRejectedValueOnce(new Error("fake-secret"));
  await expect(f.executor.provision(spec)).rejects.toThrow("QA_E2B_START_FAILED");
  expect(f.kill).toHaveBeenCalledTimes(1);
});
it("times out unhealthy startup and preserves cleanup failure", async () => {
  const f = fixture({ startupTimeoutMs: 20, health: async () => new Promise(() => {}) });
  f.kill.mockRejectedValue(new Error("fake-secret"));
  await expect(f.executor.provision(spec)).rejects.toThrow(
    "Stage provisioning failed and cleanup failed"
  );
  expect(f.kill).toHaveBeenCalledTimes(1);
});
it("owns lifetime after provision and makes repeated disposal idempotent", async () => {
  const f = fixture();
  const controller = new AbortController();
  const handle = await f.executor.provision(spec, controller.signal);
  controller.abort();
  await Promise.all([handle.asyncDispose(), handle.asyncDispose()]);
  expect(f.kill).toHaveBeenCalledTimes(1);
});
it("cleans up a sandbox returned after create cancellation", async () => {
  const f = fixture({ startupTimeoutMs: 20 });
  let finish!: (value: typeof f.sandbox) => void;
  vi.mocked(f.client.create).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  await expect(f.executor.provision(spec)).rejects.toThrow("QA_E2B_TIMEOUT");
  finish(f.sandbox);
  await vi.waitFor(() => expect(f.kill).toHaveBeenCalledTimes(1));
});
it("rejects invalid actors and pre-aborted requests before allocation", async () => {
  const f = fixture();
  await expect(f.executor.provision({ ...spec, actors: ["alice", "alice"] })).rejects.toThrow(
    /actor/
  );
  await expect(f.executor.provision(spec, AbortSignal.abort())).rejects.toThrow();
  expect(f.client.create).not.toHaveBeenCalled();
});

it("reserves finalization within the 24-hour cap before allocating", async () => {
  const f = fixture({ budgetMs: 23 * 60 * 60_000 });
  const handle = await f.executor.provision(spec);
  const metadata = vi.mocked(f.client.create).mock.calls[0][1].metadata;
  expect(Number(metadata.expiresAt) - Date.now()).toBeLessThanOrEqual(24 * 60 * 60_000);
  expect(() => fixture({ budgetMs: 23 * 60 * 60_000 + 1 })).toThrow("QA_E2B_CONFIG");
  await handle.asyncDispose();
});

it("rejects run A actor/watch capabilities at run B routes across two provisions", async () => {
  const directories: string[] = [];
  const sandboxes: {
    endpoint: string;
    config: Record<string, unknown>;
    kill: () => Promise<void>;
  }[] = [];
  const client: QaE2bClient = {
    async create() {
      const directory = await mkdtemp(join(tmpdir(), "qa-cross-run-"));
      directories.push(directory);
      let child: ReturnType<typeof spawn> | undefined;
      let exited: Promise<unknown> | undefined;
      const sandbox = {
        id: `fake-${directories.length}`,
        endpoint: "",
        config: {} as Record<string, unknown>,
        async start(config: Record<string, unknown>) {
          sandbox.config = config;
          child = spawn(
            process.execPath,
            [
              "--import",
              import.meta.resolve("tsx"),
              fileURLToPath(import.meta.resolve("@corvo/qa-stage/cli")),
            ],
            {
              env: {
                ...stageEnvironment(),
                QA_STAGE_CONFIG: JSON.stringify({
                  ...config,
                  host: "127.0.0.1",
                  port: 0,
                  dir: directory,
                }),
              },
              stdio: ["ignore", "pipe", "ignore"],
            }
          );
          exited = once(child, "exit");
          const lines = createInterface({ input: child.stdout! });
          try {
            const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10_000) });
            sandbox.endpoint = String(line).replace("QA stage listening on ", "");
          } finally {
            lines.close();
          }
        },
        async kill() {
          if (!child || child.exitCode !== null || child.signalCode !== null) return;
          child.kill("SIGTERM");
          const timer = setTimeout(() => child?.kill("SIGKILL"), 3000);
          try {
            await exited;
          } finally {
            clearTimeout(timer);
          }
        },
        async setTimeout() {},
        async read() {
          throw new Error("Unexpected artifact read");
        },
      };
      sandboxes.push(sandbox);
      return sandbox;
    },
    async *list() {},
    async kill() {},
  };
  const executor = new E2bExecutor({ ...options, client });
  try {
    const first = await executor.provision({ ...spec, runId: "run_a" });
    const second = await executor.provision({ ...spec, runId: "run_b" });
    expect(first.actorTokens.alice).not.toBe(second.actorTokens.alice);
    expect(sandboxes[0]!.config.watchToken).not.toBe(sandboxes[1]!.config.watchToken);
    for (const [source, target] of [
      [0, 1],
      [1, 0],
    ] as const) {
      const from = sandboxes[source]!,
        to = sandboxes[target]!;
      const actor = (from.config.actorTokens as Record<string, string>).alice;
      const ownActor = (to.config.actorTokens as Record<string, string>).alice;
      const mcp = (token: string) =>
        fetch(`${to.endpoint}/mcp`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
      expect((await mcp(actor!)).status).toBe(401);
      const own = await mcp(ownActor!);
      expect(own.status).toBe(200);
      await own.body?.cancel();
      const frames = (token: unknown) =>
        fetch(`${to.endpoint}/watch/frames`, {
          headers: { Authorization: `Bearer ${token}` },
        });
      expect((await frames(from.config.watchToken)).status).toBe(401);
      expect((await frames(actor)).status).toBe(401);
      const ownFrames = await frames(to.config.watchToken);
      expect(ownFrames.status).toBe(200);
      expect(await ownFrames.json()).toEqual([]);
    }
  } finally {
    await Promise.all(sandboxes.map((sandbox) => sandbox.kill()));
    await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
  }
}, 20_000);
