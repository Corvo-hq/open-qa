import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { compile, parseFlow, runFlow, type HookContext } from "@corvo/qa-engine";
import {
  FakeClock,
  FakeExecutor,
  FakeStage,
  MemoryRunStore,
  ScriptedRuntime,
} from "@corvo/qa-engine/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HookRegistry } from "./registry.ts";
import { FileHookRunner } from "./runner.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

async function fixture(source: string) {
  const root = await mkdtemp(join(tmpdir(), "qa-hooks-"));
  directories.push(root);
  await mkdir(join(root, "hooks"));
  const api = fileURLToPath(new URL("./api.ts", import.meta.url));
  await writeFile(
    join(root, "hooks/workspace.ts"),
    `import { defineHook } from ${JSON.stringify(api)};\n${source}`
  );
  const runner = new FileHookRunner({
    root,
    abortGraceMs: 40,
  });
  const context: HookContext = {
    runId: "run-1",
    attempt: 1,
    phase: "setup",
    stage: new FakeStage(),
    vars: {},
    target: { url: "https://staging.example.test" },
    actors: { alice: { id: "alice", role: "owner", views: ["home"] } },
    views: { home: { surface: "web" } },
    stageViews: { alice: { home: "home" } },
    leases: {
      alice: {
        id: "lease-1",
        actor: "alice",
        runId: "run-1",
        resources: { appUser: "qa@example.test" },
      },
    },
  };
  return { root, runner, context };
}

describe("TypeScript hook runner", () => {
  it("loads hooks and relative TypeScript imports in an ESM project", async () => {
    const { root, runner, context } = await fixture(`
      import { value } from "./helper.ts";
      export const ready = defineHook(async () => ({ value }));
    `);
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    await writeFile(join(root, "hooks/helper.ts"), 'export const value: string = "from helper";');
    expect((await runner.run({ hook: "workspace.ready" }, context)).vars).toEqual({
      value: "from helper",
    });
  });
  // Four fresh TypeScript workers need startup time when CI runs every workspace together.
  it("loads named exports, supplies context and merges JSON vars in order per run", async () => {
    const { runner, context } = await fixture(`
      export const ready = defineHook(async ({ run, lease, actors, target, params, vars }) => {
        const marker: string = run.marker;
        return { marker, email: lease.appUser, role: actors.alice.role, url: target.url, nested: { old: true }, ...params, count: vars.count ?? 1 };
      });
      export const next = defineHook(async ({ vars }) => ({ count: Number(vars.count) + 1, nested: { replaced: true } }));
      export const inspect = defineHook(async ({ phase, vars }) => ({ cleanupSaw: phase === "teardown" && vars.count === 2 }));
    `);
    const first = await runner.run(
      { hook: "workspace.ready", params: { input: "value" } },
      context
    );
    context.vars = { ...context.vars, ...first.vars };
    const second = await runner.run({ hook: "workspace.next" }, context);
    context.vars = { ...context.vars, ...second.vars };
    const teardown = await runner.run(
      { hook: "workspace.inspect" },
      { ...context, phase: "teardown" }
    );
    expect({ ...context.vars, ...teardown.vars }).toEqual({
      marker: "run-1",
      email: "qa@example.test",
      role: "owner",
      url: "https://staging.example.test",
      input: "value",
      nested: { replaced: true },
      count: 2,
      cleanupSaw: true,
    });
    expect(
      (await runner.run({ hook: "workspace.ready" }, { ...context, vars: {}, runId: "run-2" })).vars
        ?.count
    ).toBe(1);
  }, 20_000);

  it("gives a TypeScript hook each actor's stage view IDs", async () => {
    const { runner, context } = await fixture(`
      export const ready = defineHook(async ({ stageViews }) => ({
        alice: stageViews.alice.web,
        bob: stageViews.bob.web,
      }));
    `);
    context.stageViews = { alice: { web: "alice.web" }, bob: { web: "bob.web" } };
    expect((await runner.run({ hook: "workspace.ready" }, context)).vars).toEqual({
      alice: "alice.web",
      bob: "bob.web",
    });
  });

  it("propagates a hook's stage call cancellation to the host port", async () => {
    const { runner, context } = await fixture(`
      export const ready = defineHook(async ({ stage }) => {
        const controller = new AbortController();
        const work = stage.health(controller.signal);
        setTimeout(() => controller.abort(), 30);
        try { await work; } catch { return { canceled: true }; }
        return { canceled: false };
      });
    `);
    let canceled = false;
    context.stage.health = async (signal) => {
      await new Promise<void>((resolve) => {
        const stop = () => {
          canceled = true;
          resolve();
        };
        if (signal?.aborted) stop();
        else signal?.addEventListener("abort", stop, { once: true });
      });
      throw new Error("Canceled");
    };
    expect((await runner.run({ hook: "workspace.ready" }, context)).vars).toEqual({
      canceled: true,
    });
    expect(canceled).toBe(true);
  });

  it("forwards stage control calls to the injected port", async () => {
    const { runner, context } =
      await fixture(`export const ready = defineHook(async ({ stage, signal }) => {
      const view = await stage.openView({ actor: "alice", view: "home", type: "page", url: "https://example.test" }, signal);
      await stage.openView({ actor: "alice", view: "mail", type: "rendered", template: "email" }, signal);
      const rendered = await stage.renderView({ view: "mail", content: { template: "email", from: "Sample app", subject: "Ready", html: "<p>Healthy</p>" } }, signal);
      return { view: view.view, rendered: rendered.rendered };
    });`);
    expect((await runner.run({ hook: "workspace.ready" }, context)).vars).toEqual({
      view: "home",
      rendered: true,
    });
    expect((context.stage as FakeStage).views.has("home")).toBe(true);
    expect((context.stage as FakeStage).renderRequests).toEqual([
      {
        view: "mail",
        content: {
          template: "email",
          from: "Sample app",
          subject: "Ready",
          html: "<p>Healthy</p>",
        },
      },
    ]);
  });

  it("reports an unknown named export explicitly", async () => {
    const { runner, context } = await fixture(`export const ready = defineHook(async () => ({}));`);
    await expect(runner.run({ hook: "workspace.missing" }, context)).rejects.toThrow(
      "Unknown hook: workspace.missing"
    );
  });

  it("rejects traversal, escaped symlinks and missing exports without running outside code", async () => {
    const { root, runner, context } = await fixture(
      `export const ready = defineHook(async () => ({}));`
    );
    await writeFile(join(root, "outside.ts"), "throw new Error('outside code executed');");
    await symlink(join(root, "outside.ts"), join(root, "hooks/escaped.ts"));
    for (const hook of [
      "../outside.ready",
      "escaped.ready",
      "workspace.missing",
      "missing.ready",
    ]) {
      await expect(runner.run({ hook }, context)).rejects.toThrow(
        /Invalid hook|Unknown hook|outside|not found|failed/
      );
    }
  });

  it("discards invalid returns and never exposes hook stdout, stderr or thrown secrets", async () => {
    const { runner, context } = await fixture(`
      export const ready = defineHook(async () => ({ keep: true }));
      export const invalid = defineHook(async () => ({ invalid: undefined }));
      export const broken = defineHook(async () => { console.log("secret-value"); console.error("secret-value"); throw new Error("secret-value"); });
    `);
    await runner.run({ hook: "workspace.ready" }, context);
    await expect(runner.run({ hook: "workspace.invalid" }, context)).rejects.toThrow(
      "Hook failed: workspace.invalid"
    );
    await expect(runner.run({ hook: "workspace.broken" }, context)).rejects.toThrow(
      "Hook failed: workspace.broken"
    );
    expect(context.vars).toEqual({});
  });

  it("does not start an already canceled hook", async () => {
    const { runner, context } = await fixture(
      `export const ready = defineHook(async () => ({ ran: true }));`
    );
    await expect(
      runner.run({ hook: "workspace.ready" }, context, AbortSignal.abort())
    ).rejects.toThrow();
    expect(context.vars).toEqual({});
  });

  it("kills a hook whose synchronous loop cannot receive an IPC abort", async () => {
    const { root, runner, context } = await fixture(`
      import { writeFileSync } from "node:fs";
      export const ready = defineHook(async ({ params }) => {
        writeFileSync(params.started, String(process.pid));
        while (true) {}
      });
    `);
    const started = join(root, "busy-pid");
    const controller = new AbortController();
    const work = runner.run(
      { hook: "workspace.ready", params: { started } },
      context,
      controller.signal
    );
    const rejection = expect(work).rejects.toThrow();
    try {
      let pid: number | undefined;
      for (let i = 0; i < 200; i++) {
        try {
          pid = Number(await readFile(started, "utf8"));
          break;
        } catch {
          await sleep(10);
        }
      }
      expect(pid).toBeDefined();
      controller.abort();
      await rejection;
      expect(() => process.kill(pid!, 0)).toThrow();
    } finally {
      controller.abort();
      await work.catch(() => {});
      await rejection;
    }
  });

  it("waits for abort cleanup, kills an uncooperative worker and its child before settling", async () => {
    const { root, runner, context } = await fixture(`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      export const ready = defineHook(async ({ params }) => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        writeFileSync(params.pidFile, JSON.stringify([process.pid, child.pid]));
        await new Promise(() => {});
      });
    `);
    const pidFile = join(root, "pids.json");
    const controller = new AbortController();
    const work = runner.run(
      { hook: "workspace.ready", params: { pidFile } },
      context,
      controller.signal
    );
    const rejection = expect(work).rejects.toThrow();
    let pids: number[] = [];
    try {
      for (let i = 0; i < 200; i++) {
        try {
          pids = JSON.parse(await readFile(pidFile, "utf8")) as number[];
          break;
        } catch {
          await sleep(10);
        }
      }
      expect(pids).toHaveLength(2);
      controller.abort();
      await rejection;
      for (const pid of pids) {
        // A killed grandchild may remain a zombie until the container's PID 1 reaps it.
        let alive = true;
        try {
          const stat = await readFile(`/proc/${pid}/stat`, "utf8");
          alive = stat.split(") ")[1][0] !== "Z";
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
      expect(context.vars).toEqual({});
    } finally {
      controller.abort();
      await work.catch(() => {});
    }
  });

  it("lets a cooperative hook finish its abort cleanup before returning", async () => {
    const { root, runner, context } = await fixture(`
      import { writeFileSync } from "node:fs";
      export const ready = defineHook(async ({ signal, params }) => {
        writeFileSync(params.started, "ready");
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        writeFileSync(params.cleaned, "cleaned");
      });
    `);
    const started = join(root, "started");
    const cleaned = join(root, "cleaned");
    const controller = new AbortController();
    const work = runner.run(
      { hook: "workspace.ready", params: { started, cleaned } },
      context,
      controller.signal
    );
    const rejection = expect(work).rejects.toThrow();
    try {
      for (let i = 0; i < 200; i++) {
        try {
          await readFile(started);
          break;
        } catch {
          await sleep(10);
        }
      }
      controller.abort();
      await rejection;
      expect(await readFile(cleaned, "utf8")).toBe("cleaned");
    } finally {
      controller.abort();
      await work.catch(() => {});
    }
  });

  it("runs conductor teardown only after the canceled setup process has stopped", async () => {
    const { root, runner } = await fixture(`
      import { writeFileSync, readFileSync } from "node:fs";
      export const ready = defineHook(async ({ params }) => {
        writeFileSync(params.pidFile, String(process.pid));
        await new Promise(() => {});
      });
      export const reset = defineHook(async ({ params }) => {
        const pid = Number(readFileSync(params.pidFile, "utf8"));
        let stopped = false;
        try { process.kill(pid, 0); } catch { stopped = true; }
        writeFileSync(params.resultFile, String(stopped));
      });
    `);
    const pidFile = join(root, "setup-pid");
    const resultFile = join(root, "teardown-result");
    const controller = new AbortController();
    const executor = new FakeExecutor();
    const runtime = new ScriptedRuntime([]);
    const work = runFlow(
      compile(
        parseFlow({
          key: "hooks.cancel",
          name: "Hook cancellation",
          story: "Setup is canceled",
          actors: { alice: { views: ["web"] } },
          views: { web: { surface: "web" } },
          setup: [{ hook: "workspace.ready", params: { pidFile } }],
          teardown: [{ hook: "workspace.reset", params: { pidFile, resultFile } }],
          steps: [{ id: "unused", do: "This step must never start" }],
        })
      ),
      {
        executor,
        runtime,
        hooks: runner,
        placement: "local-host",
        connectStage: () => new FakeStage(),
        leases: {
          acquire: async () => {
            throw new Error("No lease requested");
          },
          release: async () => {},
        },
        store: new MemoryRunStore(),
        clock: new FakeClock(),
        ids: { next: () => "run-1" },
        target: { url: "https://example.test" },
        brief: { qaMd: "QA" },
        artifacts: () => ({ type: "directory", path: root }),
        eventGraceMs: 0,
      },
      controller.signal
    );
    try {
      for (let i = 0; i < 200; i++) {
        try {
          await readFile(pidFile);
          break;
        } catch {
          await sleep(10);
        }
      }
      controller.abort();
      expect((await work).verdict).toBe("canceled");
      expect(await readFile(resultFile, "utf8")).toBe("true");
      expect(runtime.starts).toHaveLength(0);
      expect(executor.handles[0].disposed).toBe(true);
    } finally {
      controller.abort();
      await work;
    }
  });
  it("stops workers and their children when the host is killed", async () => {
    const { root, context } = await fixture(`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      export const ready = defineHook(async ({ params }) => {
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        writeFileSync(params.pidFile, JSON.stringify([process.pid, child.pid]));
        await new Promise(() => {});
      });
    `);
    const pidFile = join(root, "orphan-pids");
    const hostScript = join(root, "host.mts");
    await writeFile(
      hostScript,
      `import { FileHookRunner } from ${JSON.stringify(new URL("./runner.ts", import.meta.url).href)};
      await new FileHookRunner({ root: ${JSON.stringify(root)} }).run({ hook: "workspace.ready", params: { pidFile: ${JSON.stringify(pidFile)} } }, ${JSON.stringify({ ...context, stage: {} })});`
    );
    const host = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), hostScript], {
      stdio: "ignore",
    });
    const closed = once(host, "close");
    let pids: number[] = [];
    try {
      await vi.waitFor(
        async () => {
          pids = JSON.parse(await readFile(pidFile, "utf8")) as number[];
          expect(pids).toHaveLength(2);
        },
        { timeout: 10_000 }
      );
      host.kill("SIGKILL");
      await closed;
      await vi.waitFor(async () => {
        for (const pid of pids) {
          let alive: boolean;
          try {
            process.kill(pid, 0);
            alive = true;
            if (process.platform === "linux")
              alive = (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1][0] !== "Z";
          } catch (error) {
            if (
              !(
                error instanceof Error &&
                "code" in error &&
                (error.code === "ESRCH" || error.code === "ENOENT")
              )
            )
              throw error;
            alive = false;
          }
          expect(alive).toBe(false);
        }
      });
    } finally {
      host.kill("SIGKILL");
      await closed;
      if (pids[0]) {
        try {
          process.kill(-pids[0], "SIGKILL");
        } catch {
          /* Already stopped. */
        }
      }
    }
  }, 20_000);

  it("times out a hung teardown, kills its process and continues every cleanup without retry", async () => {
    const { root } = await fixture(`
      import { writeFileSync, readFileSync } from "node:fs";
      export const hang = defineHook(async ({ params }) => {
        writeFileSync(params.pidFile, String(process.pid));
        await new Promise(() => {});
      });
      export const reset = defineHook(async ({ params }) => {
        const pid = Number(readFileSync(params.pidFile, "utf8"));
        try { process.kill(pid, 0); throw new Error("Still alive"); } catch (error) { if (error.code !== "ESRCH") throw error; }
        writeFileSync(params.resultFile, "cleaned");
      });
    `);
    const pidFile = join(root, "teardown-pid");
    const resultFile = join(root, "teardown-result");
    const executor = new FakeExecutor();
    const stage = new FakeStage();
    const runtime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
    let released = 0;
    const result = await runFlow(
      compile(
        parseFlow({
          key: "hooks.timeout",
          name: "Teardown timeout",
          story: "Cleanup keeps going",
          actors: { alice: { views: ["web"], lease: "qa-test" } },
          views: { web: { surface: "web" } },
          teardown: [
            { hook: "workspace.hang", params: { pidFile } },
            { hook: "workspace.reset", params: { pidFile, resultFile } },
          ],
          steps: [{ id: "ready", do: "Complete" }],
        })
      ),
      {
        executor,
        runtime,
        hooks: new FileHookRunner({ root, timeoutMs: 5000, abortGraceMs: 40 }),
        placement: "local-host",
        connectStage: () => stage,
        leases: {
          acquire: async (spec) => ({
            id: "lease-1",
            actor: spec.actor,
            runId: spec.runId,
            resources: {},
          }),
          release: async () => {
            released++;
          },
        },
        store: new MemoryRunStore(),
        clock: new FakeClock(),
        ids: { next: () => "run-1" },
        target: { url: "https://example.test" },
        brief: { qaMd: "QA" },
        artifacts: () => ({ type: "directory", path: root }),
        eventGraceMs: 0,
      }
    );
    expect(result.verdict).toBe("error");
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].cleanupErrors).toEqual([
      { action: "teardown", message: "Hook timed out: workspace.hang" },
    ]);
    expect(await readFile(resultFile, "utf8")).toBe("cleaned");
    expect(released).toBe(1);
    expect(stage.flushRequests).toHaveLength(1);
    expect(executor.handles[0].disposed).toBe(true);
    expect(runtime.sessions.every((session) => session.closed)).toBe(true);
  }, 20_000);
});

it.each(["setup", "teardown"] as const)(
  "reports %s host-hook timeout even when the hook ignores cancellation",
  async (phase) => {
    const { root, context } = await fixture("");
    const registry = new HookRegistry().register("fixture.stuck", () => new Promise(() => {}));
    const runner = new FileHookRunner({ root, registry, timeoutMs: 20 });
    await expect(runner.run({ hook: "fixture.stuck" }, { ...context, phase })).rejects.toThrow(
      "Hook timed out: fixture.stuck"
    );
  },
  1000
);

it("reports external cancellation and consumes a host hook's late rejection", async () => {
  const { root, context } = await fixture("");
  const controller = new AbortController();
  let rejectWork!: (error: Error) => void;
  let started!: () => void;
  const start = new Promise<void>((resolve) => {
    started = resolve;
  });
  const registry = new HookRegistry().register("fixture.stuck", () => {
    started();
    return new Promise((_resolve, reject) => {
      rejectWork = reject;
    });
  });
  const runner = new FileHookRunner({ root, registry, timeoutMs: 5000 });
  const reason = new Error("caller canceled");
  const result = expect(
    runner.run({ hook: "fixture.stuck" }, context, controller.signal)
  ).rejects.toBe(reason);
  await start;
  controller.abort(reason);
  await result;
  rejectWork(new Error("private-late-provider-error"));
  await sleep(0);
}, 1000);
