import { require as tsRequire } from "tsx/cjs/api";
import { jsonObjectSchema, type JsonObject } from "@corvo/qa-engine/protocol";
import type { Hook, HookInput, HookStage } from "./api.ts";

const controller = new AbortController();
// The detached group otherwise survives a host crash, including hook-spawned children.
process.once("disconnect", () => process.kill(-process.pid, "SIGKILL"));
const pending = new Map<number, { resolve(value: JsonObject): void; reject(error: Error): void }>();
let sequence = 0;
let started = false;

function send(message: JsonObject): void {
  process.send?.(message);
}
function request(
  method: string,
  input: unknown = {},
  signal?: AbortSignal,
  type = "stage"
): Promise<JsonObject> {
  controller.signal.throwIfAborted();
  signal?.throwIfAborted();
  const id = ++sequence;
  const cancel = () => {
    send({ type: "cancel", id });
    pending.get(id)?.reject(new Error("Hook stage call canceled"));
    pending.delete(id);
  };
  return new Promise<JsonObject>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    signal?.addEventListener("abort", cancel, { once: true });
    send({ type, id, method, request: input as JsonObject });
  }).finally(() => signal?.removeEventListener("abort", cancel));
}

const stage: HookStage = {
  renderView: async (input, signal) =>
    (await request("renderView", input, signal)) as unknown as Awaited<
      ReturnType<HookStage["renderView"]>
    >,
  openView: async (input, signal) =>
    (await request("openView", input, signal)) as unknown as Awaited<
      ReturnType<HookStage["openView"]>
    >,
  closeView: async (input, signal) =>
    (await request("closeView", input, signal)) as unknown as Awaited<
      ReturnType<HookStage["closeView"]>
    >,
  expect: async (input, signal) =>
    (await request("expect", input, signal)) as unknown as Awaited<ReturnType<HookStage["expect"]>>,
  recordStart: async (input, signal) =>
    (await request("recordStart", input, signal)) as unknown as Awaited<
      ReturnType<HookStage["recordStart"]>
    >,
  recordStop: async (input, signal) =>
    (await request("recordStop", input, signal)) as unknown as Awaited<
      ReturnType<HookStage["recordStop"]>
    >,
  flushArtifacts: async (input, signal) =>
    (await request("flushArtifacts", input, signal)) as unknown as Awaited<
      ReturnType<HookStage["flushArtifacts"]>
    >,
  health: async (signal) =>
    (await request("health", {}, signal)) as unknown as Awaited<ReturnType<HookStage["health"]>>,
};

process.on("message", (raw: unknown) => {
  const parsed = jsonObjectSchema.safeParse(raw);
  if (!parsed.success) return;
  const message = parsed.data;
  if (message.type === "abort") {
    controller.abort();
    for (const call of pending.values()) call.reject(new Error("Hook canceled"));
    pending.clear();
  } else if (message.type === "response" && typeof message.id === "number") {
    const call = pending.get(message.id);
    pending.delete(message.id);
    if (message.ok === true) call?.resolve(message.data as JsonObject);
    else call?.reject(new Error("Hook stage call failed"));
  } else if (message.type === "start" && !started) {
    started = true;
    void run(message);
  }
});

async function run(message: JsonObject): Promise<void> {
  try {
    const module = tsRequire(message.file as string, import.meta.url) as Record<string, unknown>;
    const hook = module[message.exportName as string];
    if (typeof hook !== "function") {
      send({ type: "failed", reason: "unknown-hook" });
      return;
    }
    controller.signal.throwIfAborted();
    const context = message.context as unknown as HookInput;
    const result = await (hook as Hook)({
      ...context,
      stage,
      browser: {
        signIn: async (actor, account) => {
          await request(
            "signIn",
            { actor: typeof actor === "string" ? actor : actor.id, account },
            undefined,
            "signIn"
          );
        },
      },
      signal: controller.signal,
    });
    const vars = result === undefined ? {} : jsonObjectSchema.parse(result);
    send({ type: "result", vars });
  } catch {
    send({ type: "failed" });
  }
}
