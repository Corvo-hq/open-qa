import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { executorContract } from "@corvo/qa-engine/testing";
import { HttpStageClient } from "./http-stage-client";
import { LocalHostExecutor, type LocalHostStageHandle } from "./local-host-executor";

const spec = { runId: "test-run", placement: "local-host" as const, actors: ["alice", "bob"] };
const handles: LocalHostStageHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.asyncDispose()));
});
async function provision(signal?: AbortSignal) {
  const handle = await new LocalHostExecutor().provision(spec, signal);
  handles.push(handle);
  return handle;
}
async function gone(pid: number) {
  await expect
    .poll(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000 }
    )
    .toBe(true);
}
const fixture = new URL("./testing/fake-stage.mjs", import.meta.url).pathname;
describe("LocalHostExecutor", () => {
  it("passes the reusable executor contract against a real stage", async () => {
    await executorContract(new LocalHostExecutor(), spec, {
      health: async (handle) => new HttpStageClient(handle).health(),
      unauthorized: async (handle) => (await fetch(`${handle.endpoint}/events`)).status === 401,
      disposed: async (handle) => {
        const local = handle as LocalHostStageHandle;
        await gone(local.pid);
        return (
          !existsSync(local.directory) &&
          (await fetch(`${handle.endpoint}/health`).then(
            () => false,
            () => true
          ))
        );
      },
      unsupportedSpec: { ...spec, views: [{ surface: "desktop" }] },
    });
  });
  it("uses an empty cwd, environment-only unique tokens and idempotent disposal", async () => {
    const handle = await provision();
    expect(handle.placement).toBe("local-host");
    expect(new Set([handle.conductorToken, ...Object.values(handle.actorTokens)]).size).toBe(3);
    expect(await readdir(handle.directory)).toEqual([]);
    expect((await new HttpStageClient(handle).health()).status).toBe("ready");
    await Promise.all([handle.asyncDispose(), handle.asyncDispose()]);
    expect(existsSync(handle.directory)).toBe(false);
    await gone(handle.pid);
  });
  it("disposes when the provision signal is aborted after readiness", async () => {
    const controller = new AbortController();
    const handle = await provision(controller.signal);
    controller.abort();
    await gone(handle.pid);
    await expect.poll(() => existsSync(handle.directory)).toBe(false);
  });
  it("cleans up when the stage crashes", async () => {
    const handle = await provision();
    process.kill(handle.pid, "SIGKILL");
    await gone(handle.pid);
    await expect.poll(() => existsSync(handle.directory)).toBe(false);
  });
  it("propagates headed mode without writing config or tokens", async () => {
    const handle = await new LocalHostExecutor({
      command: [process.execPath, fixture],
      headed: true,
    }).provision(spec);
    handles.push(handle);
    const config = (await (await fetch(`${handle.endpoint}/diagnostics`)).json()) as {
      headed: boolean;
      environmentCleared: boolean;
    };
    expect(config.headed).toBe(true);
    expect(config.environmentCleared).toBe(true);
  });
  it("escalates cleanup for an unresponsive stage and its descendant", async () => {
    const handle = await new LocalHostExecutor({
      command: [process.execPath, fixture, "stubborn"],
      shutdownGraceMs: 50,
    }).provision(spec);
    handles.push(handle);
    const { descendant } = (await (await fetch(`${handle.endpoint}/diagnostics`)).json()) as {
      descendant: number;
    };
    await handle[Symbol.asyncDispose]();
    await gone(handle.pid);
    await gone(descendant);
    expect(existsSync(handle.directory)).toBe(false);
  });
  it("cleans descendants holding stdout open after the stage leader crashes", async () => {
    const handle = await new LocalHostExecutor({
      command: [process.execPath, fixture, "inherited"],
      shutdownGraceMs: 50,
    }).provision(spec);
    handles.push(handle);
    const { descendant } = (await (await fetch(`${handle.endpoint}/diagnostics`)).json()) as {
      descendant: number;
    };
    process.kill(handle.pid, "SIGKILL");
    await gone(descendant);
    await expect.poll(() => existsSync(handle.directory)).toBe(false);
  });
  it.each(["timeout", "crash", "spawn-error", "abort"])(
    "cleans up failed provisioning: %s",
    async (mode) => {
      const prefix = `qa-failure-${mode}-${process.pid}-`;
      const executor = new LocalHostExecutor({
        command:
          mode === "spawn-error" ? ["/nonexistent-qa-stage"] : [process.execPath, fixture, mode],
        tempPrefix: join(tmpdir(), prefix),
        startupTimeoutMs: mode === "timeout" ? 100 : 5000,
        shutdownGraceMs: 50,
      });
      const controller = new AbortController();
      const pending = executor.provision(spec, controller.signal);
      if (mode === "abort") setTimeout(() => controller.abort(), 30);
      await expect(pending).rejects.toThrow();
      expect((await readdir(tmpdir())).filter((name) => name.startsWith(prefix))).toEqual([]);
    }
  );
  it("rejects desktop, foreign placement and invalid actors before spawning", async () => {
    const executor = new LocalHostExecutor();
    await expect(executor.provision({ ...spec, views: [{ surface: "desktop" }] })).rejects.toThrow(
      /desktop/
    );
    await expect(executor.provision({ ...spec, placement: "e2b" })).rejects.toThrow(/local-host/);
    await expect(executor.provision({ ...spec, actors: [] })).rejects.toThrow(/actor/);
    await expect(executor.provision({ ...spec, actors: ["alice", "alice"] })).rejects.toThrow(
      /actor/
    );
    await expect(executor.provision(spec, AbortSignal.abort())).rejects.toThrow();
  });
  it.each(["SIGINT", "SIGKILL"] as const)(
    "cleans stage and temp directory after conductor %s",
    async (signal) => {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", new URL("./testing/conductor.ts", import.meta.url).pathname],
        { stdio: ["ignore", "ignore", "pipe", "ipc"] }
      );
      try {
        const [message] = (await once(child, "message")) as [{ pid: number; directory: string }];
        child.kill(signal);
        await once(child, "exit");
        await gone(message.pid);
        await expect.poll(() => existsSync(message.directory), { timeout: 5000 }).toBe(false);
      } finally {
        child.kill("SIGKILL");
      }
    }
  );
});

it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
  "finishes cleanup after repeated supervisor %s during the grace period",
  async (signal) => {
    const handle = await new LocalHostExecutor({
      command: [process.execPath, fixture, "stubborn"],
      shutdownGraceMs: 300,
    }).provision(spec);
    const { supervisor, descendant } = (await (
      await fetch(`${handle.endpoint}/diagnostics`)
    ).json()) as {
      supervisor: number;
      descendant: number;
    };
    try {
      process.kill(supervisor, signal);
      await delay(50);
      process.kill(supervisor, signal);
      await gone(handle.pid);
      await gone(descendant);
      await expect.poll(() => existsSync(handle.directory)).toBe(false);
      await handle.asyncDispose();
    } finally {
      try {
        process.kill(-handle.pid, "SIGKILL");
      } catch {
        /* Already stopped. */
      }
      await handle.asyncDispose().catch(() => {});
      await rm(handle.directory, { recursive: true, force: true });
    }
  }
);

it("bounds cleanup when a detached descendant holds stdout open", async () => {
  const handle = await new LocalHostExecutor({
    command: [process.execPath, fixture, "escaped"],
    shutdownGraceMs: 20,
    shutdownTimeoutMs: 50,
  }).provision(spec);
  const { descendant } = (await (await fetch(`${handle.endpoint}/diagnostics`)).json()) as {
    descendant: number;
  };
  try {
    const started = performance.now();
    await expect(handle.asyncDispose()).rejects.toThrow("Stage supervisor cleanup failed");
    expect(performance.now() - started).toBeLessThan(3000);
    await gone(handle.pid);
    expect(existsSync(handle.directory)).toBe(false);
  } finally {
    try {
      process.kill(-descendant, "SIGKILL");
    } catch {
      /* Already stopped. */
    }
    await handle.asyncDispose().catch(() => {});
  }
});

it("kills a frozen supervisor and its stage within a bounded disposal", async () => {
  const handle = await new LocalHostExecutor({
    command: [process.execPath, fixture],
    shutdownGraceMs: 20,
    shutdownTimeoutMs: 50,
  }).provision(spec);
  const { supervisor } = (await (await fetch(`${handle.endpoint}/diagnostics`)).json()) as {
    supervisor: number;
  };
  try {
    process.kill(supervisor, "SIGSTOP");
    const started = performance.now();
    await expect(handle.asyncDispose()).rejects.toThrow("Stage supervisor cleanup timed out");
    expect(performance.now() - started).toBeLessThan(3000);
    await gone(handle.pid);
    await gone(supervisor);
    expect(existsSync(handle.directory)).toBe(false);
  } finally {
    try {
      process.kill(supervisor, "SIGKILL");
    } catch {
      /* Already stopped. */
    }
    await handle.asyncDispose().catch(() => {});
  }
});

// Allow 3s for readiness, 1070ms for cleanup escalation and 1s to reap the
// supervisor, plus scheduling headroom on shared runners. Keep each bound intact.
it("preserves the provisioning failure and cleanup failure together", async () => {
  const prefix = `qa-aggregate-${process.pid}-`;
  const fixtureDirectory = await mkdtemp(join(tmpdir(), "qa-stuck-startup-"));
  const stopped = join(fixtureDirectory, "supervisor-stopped");
  const controller = new AbortController();
  const executor = new LocalHostExecutor({
    command: [process.execPath, fixture, "stuck-startup", stopped],
    tempPrefix: join(tmpdir(), prefix),
    shutdownGraceMs: 20,
    shutdownTimeoutMs: 50,
  });
  const pending = executor.provision(spec, controller.signal).catch((cause: unknown) => cause);
  try {
    // Cancel only after the fixture has frozen its supervisor. A short startup
    // timer can expire before Node even starts under CPU contention.
    await expect.poll(() => existsSync(stopped), { timeout: 3000 }).toBe(true);
    controller.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(AggregateError);
    const aggregate = error as AggregateError;
    expect(aggregate.errors).toHaveLength(2);
    expect(aggregate.errors[0].message).toMatch(/canceled or timed out/);
    expect(aggregate.errors[1].message).toBe("Stage supervisor cleanup timed out");
    expect(aggregate.cause).toBe(aggregate.errors[0]);
    expect((await readdir(tmpdir())).filter((name) => name.startsWith(prefix))).toEqual([]);
  } finally {
    controller.abort();
    await pending;
    await rm(fixtureDirectory, { recursive: true, force: true });
  }
}, 15000);
