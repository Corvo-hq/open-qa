import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { HookCall, HookContext, HookRunner, HookResult } from "@corvo/qa-engine";
import { leaseVariables } from "@corvo/qa-engine";
import { controlSchemas, jsonObjectSchema, type JsonObject } from "@corvo/qa-engine/protocol";
import { HookRegistry } from "./registry.ts";
import { ConsumerRegistryError, loadConsumerRegistry } from "./consumer.ts";
import { HookResolutionError, resolveHook } from "./loader.ts";
import { SessionCacheError } from "./session-store.ts";

export interface FileHookRunnerOptions {
  root: string;
  registry?: HookRegistry;
  env?: NodeJS.ProcessEnv;
  hostEnv?: NodeJS.ProcessEnv;
  abortGraceMs?: number;
  timeoutMs?: number;
}

export class FileHookRunner implements HookRunner {
  private registry: Promise<HookRegistry> | undefined;
  constructor(private readonly options: FileHookRunnerOptions) {}

  private consumer(): Promise<HookRegistry> {
    return (this.registry ??= this.options.registry
      ? Promise.resolve(this.options.registry)
      : loadConsumerRegistry(this.options.root, { env: this.options.hostEnv }));
  }

  async run(call: HookCall, context: HookContext, signal?: AbortSignal): Promise<HookResult> {
    signal?.throwIfAborted();
    const external = signal;
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(),
      this.options.timeoutMs ?? (context.phase === "teardown" ? 60_000 : 180_000)
    );
    signal = AbortSignal.any([deadline.signal, ...(signal ? [signal] : [])]);
    let registry: HookRegistry | undefined;
    try {
      registry = await raceAbort(this.consumer(), signal);
      signal.throwIfAborted();
      const registered = registry.get(call.hook);
      if (registered) {
        const result = await raceAbort(registered(call, context, signal), signal);
        signal.throwIfAborted();
        return result ?? {};
      }
      const hook = await resolveHook(this.options.root, call.hook);
      signal?.throwIfAborted();
      const result = await this.execute(hook, call, context, registry, signal);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      external?.throwIfAborted();
      if (error instanceof HookResolutionError || error instanceof ConsumerRegistryError)
        throw error;
      const reason =
        registry?.services.publicError?.(error) ??
        (error instanceof SessionCacheError ? error.message : undefined);
      if (reason)
        // eslint-disable-next-line preserve-caught-error -- Consumer adapters opt in only fixed public reasons.
        throw new Error(
          `Hook ${deadline.signal.aborted ? "timed out" : "failed"}: ${call.hook}: ${reason}`
        );
      // eslint-disable-next-line preserve-caught-error -- Hook/provider causes may contain secrets.
      if (deadline.signal.aborted) throw new Error(`Hook timed out: ${call.hook}`);
      // eslint-disable-next-line preserve-caught-error -- Hook/provider causes may contain secrets.
      throw new Error(`Hook failed: ${call.hook}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async signIn(
    registry: HookRegistry,
    context: HookContext,
    actor: string,
    account: string,
    signal?: AbortSignal
  ): Promise<Record<string, JsonObject>> {
    if (!registry.services.signIn) throw new Error("Browser sign-in service is not registered");
    return registry.services.signIn(context, actor, account, signal);
  }

  private execute(
    hook: { file: string; exportName: string },
    call: HookCall,
    context: HookContext,
    registry: HookRegistry,
    signal?: AbortSignal
  ): Promise<HookResult> {
    return new Promise((resolve, reject) => {
      const operations = new AbortController();
      const child = fork(fileURLToPath(new URL("./worker.ts", import.meta.url)), [], {
        cwd: this.options.root,
        execArgv: ["--import", import.meta.resolve("tsx")],
        env: { PATH: process.env.PATH, ...this.options.env },
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        // Advanced serialization preserves invalid JSON values until the boundary validator.
        serialization: "advanced",
      });
      let result: JsonObject | undefined;
      const storageStates: Record<string, JsonObject> = {};
      const active = new Set<Promise<void>>();
      const requests = new Map<number, AbortController>();
      let failed = false;
      let authError: unknown;
      let unknownHook = false;
      let stopping = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        clearTimeout(timer);
        operations.abort();
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ESRCH"))
              reject(error);
          }
        }
      };
      const send = (message: JsonObject) => {
        if (child.connected) child.send(message, () => {});
      };
      const cancel = () => {
        operations.abort();
        send({ type: "abort" });
        timer ??= setTimeout(stop, this.options.abortGraceMs ?? 250);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      child.on("message", (raw: unknown) => {
        if (stopping) return;
        const parsed = jsonObjectSchema.safeParse(raw);
        if (!parsed.success) {
          failed = true;
          stop();
          return;
        }
        const message = parsed.data;
        if (message.type === "result") {
          const value = jsonObjectSchema.safeParse(message.vars);
          if (value.success) result = value.data;
          else failed = true;
          stop();
        } else if (message.type === "failed") {
          unknownHook = message.reason === "unknown-hook";
          failed = true;
          stop();
        } else if (message.type === "cancel" && typeof message.id === "number") {
          requests.get(message.id)?.abort();
        } else if (
          (message.type === "stage" || message.type === "signIn") &&
          typeof message.id === "number" &&
          typeof message.method === "string"
        ) {
          const abort = new AbortController();
          const requestSignal = AbortSignal.any([operations.signal, abort.signal]);
          const id = message.id;
          requests.set(id, abort);
          const work = (
            message.type === "stage"
              ? stageCall(context, message.method, message.request, requestSignal)
              : this.signIn(
                  registry,
                  context,
                  String((message.request as JsonObject)?.actor),
                  String((message.request as JsonObject)?.account),
                  requestSignal
                ).then((states) => {
                  requestSignal.throwIfAborted();
                  Object.assign(storageStates, states);
                  return {};
                })
          )
            .then(
              (data) => {
                if (!stopping) send({ type: "response", id: message.id, ok: true, data });
              },
              (error: unknown) => {
                if (message.type === "signIn") authError = error;
                if (!stopping)
                  send({
                    type: "response",
                    id: message.id,
                    ok: false,
                  });
              }
            )
            .finally(() => {
              requests.delete(id);
              active.delete(work);
            });
          active.add(work);
        } else {
          failed = true;
          stop();
        }
      });
      child.once("error", () => {
        failed = true;
        stop();
      });
      child.once("close", async () => {
        stop();
        await Promise.allSettled([...active]);
        signal?.removeEventListener("abort", cancel);
        if (signal?.aborted) reject(signal.reason);
        else if (unknownHook) reject(new HookResolutionError(`Unknown hook: ${call.hook}`));
        else if (failed || result === undefined)
          reject(authError ?? new Error(`Hook failed: ${call.hook}`));
        else resolve({ vars: result, storageStates });
      });
      if (signal?.aborted) cancel();
      else {
        const actor = Object.keys(context.actors).find(
          (name) => context.actors[name]?.kind !== "system"
        );
        const lease = actor === undefined ? undefined : context.leases[actor];
        send({
          type: "start",
          ...hook,
          context: {
            runId: context.runId,
            attempt: context.attempt,
            phase: context.phase,
            leases: context.leases as unknown as JsonObject,
            run: {
              id: context.runId,
              marker: context.marker ?? context.runId,
              attempt: context.attempt,
            },
            lease: {
              ...leaseVariables(lease, context.leases.$flow, actor),
              ...lease?.resources,
              ...(actor !== undefined && registry.services.lease?.(context, actor)),
            },
            actors: context.actors as unknown as JsonObject,
            target: context.target,
            views: context.views as unknown as JsonObject,
            stageViews: context.stageViews as unknown as JsonObject,
            params: call.params ?? {},
            vars: context.vars,
          },
        });
      }
    });
  }
}

async function stageCall(
  context: HookContext,
  method: string,
  request: unknown,
  signal: AbortSignal
): Promise<JsonObject> {
  signal.throwIfAborted();
  const { stage } = context;
  switch (method) {
    case "openView":
      return { ...(await stage.openView(controlSchemas.openView.request.parse(request), signal)) };
    case "renderView":
      return {
        ...(await stage.renderView(controlSchemas.renderView.request.parse(request), signal)),
      };
    case "closeView":
      return {
        ...(await stage.closeView(controlSchemas.closeView.request.parse(request), signal)),
      };
    case "expect":
      return { ...(await stage.expect(controlSchemas.expect.request.parse(request), signal)) };
    case "recordStart":
      return {
        ...(await stage.recordStart(controlSchemas.recordStart.request.parse(request), signal)),
      };
    case "recordStop":
      return {
        ...(await stage.recordStop(controlSchemas.recordStop.request.parse(request), signal)),
      };
    case "flushArtifacts":
      return {
        ...(await stage.flushArtifacts(
          controlSchemas.flushArtifacts.request.parse(request),
          signal
        )),
      };
    case "health":
      return { ...(await stage.health(signal)) };
    default:
      throw new Error("Unknown hook stage method");
  }
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    let fallback: NodeJS.Immediate | undefined;
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      clearImmediate(fallback);
    };
    const abort = () => {
      // Let cooperative hooks attach their public failure detail before the bounded fallback.
      fallback = setImmediate(() => {
        cleanup();
        reject(signal.reason);
      });
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      }
    );
    if (signal.aborted) abort();
  });
}
