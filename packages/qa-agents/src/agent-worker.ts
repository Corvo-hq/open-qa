import type { Readable, Writable } from "node:stream";
import type { AgentRuntime } from "@corvo/qa-engine";
import { SecretRedactor } from "@corvo/qa-engine";
import { z } from "zod";
import { agentEventSchema, agentStartSchema } from "./agent-wire";
import { stageModelAccess } from "./stage-access";

/** One isolated runtime session; stdout is exclusively the bounded JSONL protocol. */
export async function serveAgentWorker(
  runtime: AgentRuntime,
  config: unknown,
  input: Readable,
  output: Writable,
  signal?: AbortSignal
) {
  const start = agentStartSchema.parse(config);
  const access = stageModelAccess(runtime.id, start.access);
  const redactor = new SecretRedactor();
  redactor.add([start.mcp.token, ...Object.values(access.env)]);
  const session = await runtime.start({ ...start, access }, signal);

  const write = async (value: unknown) => {
    const line = JSON.stringify(redactor.json(value));
    if (line.length > 1_048_576) throw new Error("Stage agent response exceeds size limit");
    await new Promise<void>((resolve, reject) =>
      output.write(line + "\n", (error) => (error ? reject(error) : resolve()))
    );
  };
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= session.close());
  const queue: { instruction: string; bytes: number }[] = [];
  let queuedBytes = 0;
  let ended = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  const disconnect = () => {
    ended = true;
    queue.length = 0;
    queuedBytes = 0;
    wake?.();
    void close().catch(() => {});
  };
  const abort = () => {
    input.destroy();
    disconnect();
  };
  signal?.addEventListener("abort", abort, { once: true });
  input.once("close", disconnect);
  // Consume independently of turns: a paused async generator can otherwise hide EOF.
  const reader = (async () => {
    try {
      for await (const line of inputLines(input)) {
        if (ended) break;
        const bytes = Buffer.byteLength(line);
        queuedBytes += bytes;
        if (queuedBytes > 4 * 1_048_576 || queue.length >= 64)
          throw new Error("Stage agent instruction queue exceeds size limit");
        const { instruction } = z
          .strictObject({ instruction: z.string().max(1_048_576) })
          .parse(JSON.parse(line));
        queue.push({ instruction, bytes });
        wake?.();
      }
    } catch (error) {
      failure = error;
    } finally {
      disconnect();
    }
  })();
  try {
    signal?.throwIfAborted();
    await write({ kind: "ready" });
    while (!ended) {
      const next = queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }
      queuedBytes -= next.bytes;
      for await (const event of session.turn(next.instruction, signal))
        await write(agentEventSchema.parse(event));
    }
    if (failure) throw failure;
  } finally {
    signal?.removeEventListener("abort", abort);
    input.off("close", disconnect);
    input.destroy();
    disconnect();
    await Promise.all([reader, close()]);
  }
}

async function* inputLines(input: Readable) {
  let pending = "";
  input.setEncoding("utf8");
  for await (const chunk of input) {
    pending += String(chunk);
    let index: number;
    while ((index = pending.indexOf("\n")) >= 0) {
      if (index > 1_048_576) throw new Error("Stage agent instruction exceeds size limit");
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      yield line;
    }
    if (pending.length > 1_048_576) throw new Error("Stage agent instruction exceeds size limit");
  }
  if (pending) throw new Error("Incomplete stage agent instruction");
}
