import type { GmailCredentials } from "./vendor/gmail";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Executor, ProvisionSpec, StageHandle } from "@corvo/qa-engine";
import type { z } from "zod";
import type { accessHeadersSchema, SystemConfig } from "@corvo/qa-engine/protocol";
import { HttpStageClient } from "./http-stage-client";
import { stageEnvironment } from "./stage-environment";

export interface LocalHostExecutorOptions {
  redactions?: readonly string[];
  systems?: SystemConfig;
  headed?: boolean;
  discord?: { botToken: string };
  email?: GmailCredentials;
  page?: {
    target: "dev" | "staging" | "prod";
    allowedOrigins: string[];
    exploreSteps?: number;
    sensitiveSelectors?: string[];
    allowedHosts?: string[];
    targetOrigin?: string;
    access?: { origin: string; clientId: string; clientSecret: string };
    accessHeaders?: z.infer<typeof accessHeadersSchema>;
    permissions: Record<string, string[]>;
  };
  startupTimeoutMs?: number;
  shutdownGraceMs?: number;
  shutdownTimeoutMs?: number;
  tempPrefix?: string;
  command?: readonly [string, ...string[]];
}
export interface LocalHostStageHandle extends StageHandle, AsyncDisposable {
  readonly pid: number;
  readonly directory: string;
}

export class LocalHostExecutor implements Executor {
  constructor(private readonly options: LocalHostExecutorOptions = {}) {}

  async provision(spec: ProvisionSpec, signal?: AbortSignal): Promise<LocalHostStageHandle> {
    signal?.throwIfAborted();
    if (process.platform === "win32") throw new Error("local-host requires POSIX process groups");
    if (spec.placement !== "local-host")
      throw new Error("local-host cannot provision another placement");
    if (spec.views?.some((view) => view.surface === "desktop"))
      throw new Error("local-host does not support desktop views; use the e2b executor");
    if (
      !spec.actors.length ||
      spec.actors.some((actor) => !actor.trim()) ||
      new Set(spec.actors).size !== spec.actors.length
    ) {
      throw new Error("At least one unique, nonempty actor is required");
    }
    const command = this.options.command ?? [
      process.execPath,
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(import.meta.resolve("@corvo/qa-stage/cli")),
    ];
    const graceMs = this.options.shutdownGraceMs ?? 1000;
    const shutdownTimeoutMs = this.options.shutdownTimeoutMs ?? 5000;
    const deadline = AbortSignal.timeout(this.options.startupTimeoutMs ?? 30_000);
    const startup = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const directory = await mkdtemp(this.options.tempPrefix ?? join(tmpdir(), "open-qa-stage-"));
    const conductorToken = randomBytes(32).toString("hex");
    const actorTokens = Object.fromEntries(
      spec.actors.map((actor) => [actor, randomBytes(32).toString("hex")])
    );
    const supervisor = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("./stage-supervisor.mjs", import.meta.url)),
        JSON.stringify(command),
        String(graceMs),
        String(shutdownTimeoutMs),
      ],
      {
        detached: true, // Keep the supervisor alive to flush artifacts after terminal group signals.
        cwd: directory,
        env: {
          ...stageEnvironment(),
          OPEN_QA_PROVIDER_MODULES:
            process.env.OPEN_QA_STAGE_PROVIDER_MODULES ?? process.env.OPEN_QA_PROVIDER_MODULES,
          QA_STAGE_CONFIG: JSON.stringify({
            host: "127.0.0.1",
            port: 0,
            providers: spec.providers,
            dir: directory,
            conductorToken,
            actorTokens,
            headed: this.options.headed ?? false,
            page: this.options.page,
            discord: this.options.discord,
            email: this.options.email,
            systems: this.options.systems,
            redactions: this.options.redactions,
          }),
        },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      }
    );
    let stagePid: number | undefined;
    const trackStage = (value: unknown) => {
      if (
        value &&
        typeof value === "object" &&
        "pid" in value &&
        typeof value.pid === "number" &&
        Number.isInteger(value.pid) &&
        value.pid > 0
      ) {
        stagePid = value.pid;
      }
    };
    supervisor.on("message", trackStage);
    let failure: Error | undefined;
    const exited = new Promise<void>((resolve) => {
      supervisor.once("error", () => {
        failure = new Error("Cannot start the stage supervisor");
        resolve();
      });
      supervisor.once("exit", (code) => {
        if (code !== 0) failure ??= new Error("Stage supervisor cleanup failed");
        resolve();
      });
    });
    let disposal: Promise<void> | undefined;
    const dispose = (): Promise<void> =>
      (disposal ??= (async () => {
        signal?.removeEventListener("abort", abort);
        if (supervisor.connected) supervisor.send({ type: "stop" }, () => {});
        if (!(await settlesWithin(exited, graceMs + shutdownTimeoutMs + 1000))) {
          failure = new Error("Stage supervisor cleanup timed out");
          if (stagePid) {
            try {
              process.kill(-stagePid, "SIGKILL");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
          supervisor.kill("SIGKILL");
          await settlesWithin(exited, 1000);
        }
        await rm(directory, { recursive: true, force: true });
        if (failure) throw failure;
      })());
    const abort = () => {
      void dispose().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    void exited.then(() => {
      signal?.removeEventListener("abort", abort);
      supervisor.removeListener("message", trackStage);
    });
    try {
      startup.throwIfAborted();
      let ready: { endpoint: string; pid: number };
      let removeListeners = () => {};
      try {
        ready = await new Promise((resolve, reject) => {
          const canceled = () => reject(new Error("Stage provisioning was canceled or timed out"));
          const message = (value: unknown) => {
            if (
              value &&
              typeof value === "object" &&
              "endpoint" in value &&
              typeof value.endpoint === "string" &&
              /^http:\/\/127\.0\.0\.1:\d+$/.test(value.endpoint) &&
              "pid" in value &&
              typeof value.pid === "number"
            ) {
              resolve({ endpoint: value.endpoint, pid: value.pid });
            }
          };
          removeListeners = () => {
            startup.removeEventListener("abort", canceled);
            supervisor.removeListener("message", message);
          };
          startup.addEventListener("abort", canceled, { once: true });
          supervisor.on("message", message);
          void exited.then(() =>
            reject(failure ?? new Error("Stage exited before becoming ready"))
          );
          if (startup.aborted) canceled();
        });
      } finally {
        removeListeners();
      }
      const client = new HttpStageClient({ endpoint: ready.endpoint, conductorToken });
      while (true) {
        startup.throwIfAborted();
        const health = await Promise.race([
          client.health(startup),
          exited.then(() => {
            throw new Error("Stage exited before becoming ready");
          }),
        ]);
        if (health.status === "ready") break;
        await delay(25, undefined, { signal: startup });
      }
      startup.throwIfAborted();
      return {
        ...ready,
        directory,
        placement: "local-host",
        conductorToken,
        actorTokens,
        asyncDispose: dispose,
        [Symbol.asyncDispose]: dispose,
      };
    } catch (error) {
      const failures = [error];
      try {
        await dispose();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
      if (failures.length > 1) {
        throw new AggregateError(failures, "Stage provisioning failed and cleanup failed", {
          cause: error,
        });
      }
      throw error;
    }
  }
}

async function settlesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
