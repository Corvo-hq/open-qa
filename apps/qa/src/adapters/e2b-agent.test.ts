import { expect, it, vi } from "vitest";
import type { Sandbox } from "e2b";
import { launchE2bAgent } from "./e2b-agent";

it("waits for native process-group cleanup beyond five seconds before killing the worker", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const handle = {
    wait: () => done,
    closeStdin: vi.fn(async () => {
      setTimeout(finish, 11_000);
    }),
    kill: vi.fn(async () => {
      finish();
    }),
    sendStdin: vi.fn(),
  };
  try {
    const process = await launchE2bAgent(
      { commands: { run: async () => handle } } as unknown as Sandbox,
      {
        actor: "a",
        system: "QA",
        toolMode: "none",
        mcp: { url: "http://127.0.0.1/mcp", token: "fake" },
      }
    );
    const closing = process.close();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(handle.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6_000);
    await closing;
    expect(handle.kill).not.toHaveBeenCalled();
  } finally {
    finish();
    vi.useRealTimers();
  }
});

it("starts the shared worker with credentials only in its process env and closes via EOF", async () => {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const handle = {
    wait: () => done,
    closeStdin: vi.fn(async () => {
      finish();
    }),
    kill: vi.fn(),
    sendStdin: vi.fn(async () => {}),
  };
  const run = vi.fn(async (_command: string, options: { onStdout: (chunk: string) => void }) => {
    options.onStdout('{"kind":"ready"}\n');
    return handle;
  });
  const start = {
    actor: "visitor",
    toolMode: "none" as const,
    mcp: { url: "http://127.0.0.1:4101/mcp", token: "fake-actor" },
    system: "QA only",
    access: { mode: "env" as const, env: { ANTHROPIC_API_KEY: "fake-model" } },
  };
  const process = await launchE2bAgent({ commands: { run } } as unknown as Sandbox, start);
  expect(run.mock.calls[0]![0]).toBe("node /opt/open-qa-stage/stage.mjs --agent");
  expect(run.mock.calls[0]![1]).toMatchObject({
    envs: { QA_AGENT_CONFIG: JSON.stringify(start) },
    stdin: true,
    background: true,
  });
  expect(await process.output[Symbol.asyncIterator]().next()).toEqual({
    value: '{"kind":"ready"}\n',
    done: false,
  });
  await process.send('{"instruction":"inspect"}\n');
  expect(handle.sendStdin).toHaveBeenCalledOnce();
  await Promise.all([process.close(), process.close()]);
  expect(handle.closeStdin).toHaveBeenCalledOnce();
  expect(handle.kill).not.toHaveBeenCalled();
});

it("bounds a stalled reader's queued output and terminates the worker", async () => {
  const handle = {
    wait: async () => {},
    closeStdin: vi.fn(async () => {}),
    kill: vi.fn(),
    sendStdin: vi.fn(),
  };
  const run = vi.fn(async (_command: string, options: { onStdout: (chunk: string) => void }) => {
    options.onStdout("x".repeat(4 * 1_048_576 + 1));
    return handle;
  });
  const process = await launchE2bAgent({ commands: { run } } as unknown as Sandbox, {
    actor: "a",
    system: "QA",
    toolMode: "none",
    mcp: { url: "http://127.0.0.1/mcp", token: "fake" },
  });
  await expect(process.output[Symbol.asyncIterator]().next()).rejects.toThrow(
    "Stage agent process failed"
  );
  expect(handle.closeStdin).toHaveBeenCalledOnce();
});
