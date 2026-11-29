import enginePackage from "@corvo/qa-engine/package.json" with { type: "json" };
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { z } from "zod";
import type { ProgramContext } from "@corvo/qa-engine";
import { jsonObjectSchema } from "@corvo/qa-engine/protocol";
import { createProgramScratch, removeProgramScratch } from "./program-scratch";

export const DEFAULT_PROGRAM_MINUTES = 15;
const maxLineBytes = 1024 * 1024;
const maxStringLength = 64 * 1024;
const maxInflightCalls = 128;
const maxPendingWriteBytes = 8 * 1024 * 1024;
const name = z.string().min(1).max(128);

const id = z.number().int().positive().safe();
const call = z.discriminatedUnion("method", [
  z
    .object({
      type: z.literal("call"),
      id,
      method: z.literal("tool"),
      actor: name,
      tool: name,
      args: jsonObjectSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("call"),
      id,
      method: z.literal("do"),
      actor: name,
      instruction: z.string().max(maxStringLength),
    })
    .strict(),
  z
    .object({
      type: z.literal("call"),
      id,
      method: z.literal("expect"),
      surface: name,
      name,
      params: jsonObjectSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("call"),
      id,
      method: z.literal("together"),
      calls: z
        .array(z.object({ actor: name, tool: name, args: jsonObjectSchema }).strict())
        .min(1)
        .max(32),
    })
    .strict(),
]);
const messageSchema = z.union([
  call,
  z.object({ type: z.literal("ready") }).strict(),
  z
    .object({
      type: z.literal("done"),
      error: z.string().max(2048).optional(),
      callId: id.optional(),
    })
    .strict(),
]);

export async function runProgram(
  source: string,
  context: ProgramContext,
  timeoutMs = DEFAULT_PROGRAM_MINUTES * 60_000
): Promise<void> {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major! < 22 || (major === 22 && minor! < 13))
    throw new Error(`Program flows require Node.js 22.13 or newer; found ${process.versions.node}`);
  if (process.platform !== "linux") throw new Error("Program flows require Linux with seccomp");
  context.signal.throwIfAborted();
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const directory = await createProgramScratch();
  try {
    context.signal.throwIfAborted();
    await execute(
      code,
      directory,
      context,
      AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)])
    );
  } finally {
    await removeProgramScratch(directory);
  }
}

async function execute(
  code: string,
  directory: string,
  context: ProgramContext,
  signal: AbortSignal
): Promise<void> {
  const worker = fileURLToPath(new URL("./program-worker.mjs", import.meta.url));
  const child = spawn(
    "/usr/bin/python3",
    [
      "-I",
      "-S",
      fileURLToPath(new URL("./program-sandbox.py", import.meta.url)),
      String(process.pid),
      process.execPath,
      "--permission",
      "--no-experimental-sqlite",
      "--max-old-space-size=256",
      `--allow-fs-read=${worker}`,
      `--allow-fs-read=${directory}`,
      `--allow-fs-write=${directory}`,
      worker,
    ],
    {
      cwd: directory,
      env: { LANG: "C.UTF-8", TZ: "UTC" },
      stdio: ["pipe", "ignore", "pipe", "pipe"],
    }
  );
  const actors = Object.keys(context).filter(
    (key) => !["expect", "together", "signal"].includes(key)
  );
  const expectations = Object.fromEntries(
    Object.entries(context.expect).map(([surface, methods]) => [surface, Object.keys(methods)])
  );
  const errors = new Map<number, unknown>();
  const seen = new Set<number>();
  let done = false;
  let failure: unknown;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  let stderr = "";
  let ready = false;
  let inflight = 0;
  child.stderr!.on("data", (data: Buffer) => {
    if (!ready) stderr = (stderr + data.toString()).slice(0, 2048);
  });
  function stop(error?: unknown) {
    if (done) return;
    done = true;
    failure ??= error;
    child.kill("SIGKILL");
  }
  function send(message: unknown) {
    if (done) return;
    try {
      const line = JSON.stringify(message) + "\n";
      if (child.stdin!.writableLength + Buffer.byteLength(line) > maxPendingWriteBytes) {
        stop(new Error("Program worker is not reading replies (8 MiB pending write limit)"));
        return;
      }
      child.stdin!.write(line, (error) => {
        if (error) stop(new Error("Program worker pipe disconnected"));
      });
    } catch {
      stop(new Error("Program worker reply could not be serialized"));
    }
  }
  child.stdin!.on("error", () => stop(new Error("Program worker pipe disconnected")));
  const abort = () => {
    send({ type: "abort" });
    failure = signal.reason ?? new Error("Program flow canceled");
    abortTimer = setTimeout(() => stop(failure), 50);
  };
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", (error) => {
      failure = new Error(`Program worker could not start: ${error.message}`);
    });
    child.once("close", (code, exitSignal) => {
      if (!done)
        failure ??= new Error(
          `Program worker exited unexpectedly (${exitSignal ?? code})${!ready && stderr ? `: ${stderr.trim()}` : ""}`
        );
      if (failure !== undefined) reject(failure);
      else resolve();
    });
  });
  const invalid = () => stop(new Error("Invalid program worker IPC message"));
  let partial = Buffer.alloc(0);
  const output = child.stdio[3] as Readable;
  output.on("end", () => {
    if (partial.length && !done) invalid();
  });
  output.on("error", invalid);
  output.on("data", (chunk: Buffer) => {
    if (done) return;
    let offset = 0;
    while (offset < chunk.length && !done) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (partial.length + end - offset > maxLineBytes) return invalid();
      partial = Buffer.concat([partial, chunk.subarray(offset, end)]);
      if (newline < 0) return;
      const line = partial;
      partial = Buffer.alloc(0);
      try {
        const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
        checkStructure(raw);
        const message = messageSchema.parse(raw);
        receive(message);
      } catch {
        return invalid();
      }
      offset = newline + 1;
    }
  });
  function receive(message: z.infer<typeof messageSchema>) {
    if (message.type === "ready") {
      if (ready) return invalid();
      ready = true;
      send({ type: "start", code, actors, expectations, engineModule: enginePackage.name });
      return;
    }
    if (!ready) return invalid();
    if (message.type === "done") {
      stop(
        message.error === undefined
          ? undefined
          : (errors.get(message.callId ?? 0) ?? new Error(`Program flow failed: ${message.error}`))
      );
      return;
    }
    if (seen.has(message.id)) return invalid();
    if (inflight >= maxInflightCalls) {
      stop(new Error("Program worker exceeded the 128 in-flight call limit"));
      return;
    }
    seen.add(message.id);
    inflight++;
    void (async () => {
      let reply;
      try {
        let value: unknown;
        if (message.method === "together") value = await context.together(message.calls);
        else if (message.method === "expect") {
          if (
            !Object.hasOwn(expectations, message.surface) ||
            !expectations[message.surface]!.includes(message.name)
          )
            throw new Error("Unknown program expectation");
          const methods = context.expect[message.surface as keyof typeof context.expect] as Record<
            string,
            (params: unknown) => Promise<void>
          >;
          value = await methods[message.name]!(message.params);
        } else {
          if (!actors.includes(message.actor))
            throw new Error(`Unknown program actor ${message.actor}`);
          value =
            message.method === "tool"
              ? await context[message.actor]!.tool(message.tool, message.args)
              : await context[message.actor]!.do(message.instruction);
        }
        reply = { type: "reply", id: message.id, ok: true, value: value ?? null };
      } catch (error) {
        errors.set(message.id, error);
        reply = {
          type: "reply",
          id: message.id,
          ok: false,
          error: error instanceof Error ? error.message : "Program call failed",
        };
      }
      send(reply);
    })()
      .catch(() => stop(new Error("Program worker call failed")))
      .finally(() => inflight--);
  }
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    await exited;
  } finally {
    clearTimeout(abortTimer);
    signal.removeEventListener("abort", abort);
    child.kill("SIGKILL");
  }
}

function checkStructure(value: unknown): void {
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (depth > 32 || (typeof value === "string" && value.length > maxStringLength))
      throw new Error("Invalid structure");
    if (value !== null && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (key.length > 128) throw new Error("Invalid key");
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}
