import type { AgentRuntime, AgentSession, AgentStartOptions } from "@corvo/qa-engine";
import { SecretRedactor } from "@corvo/qa-engine";
import { agentMessageSchema } from "./agent-wire";
import { stageModelAccess } from "./stage-access";

export interface AgentProcess {
  output: AsyncIterable<string>;
  send(message: string): Promise<void>;
  close(): Promise<void>;
}

export class RemoteAgentRuntime implements AgentRuntime {
  constructor(
    readonly id: string,
    private readonly launch: (
      start: AgentStartOptions,
      signal?: AbortSignal
    ) => Promise<AgentProcess>
  ) {}
  async start(start: AgentStartOptions, signal?: AbortSignal): Promise<AgentSession> {
    signal?.throwIfAborted();
    const access = stageModelAccess(this.id, start.access ?? { mode: "inherit-login" });
    const redactor = new SecretRedactor();
    redactor.add([start.mcp.token, ...Object.values(access.env)]);
    let process: AgentProcess;
    try {
      process = await this.launch({ ...start, access }, signal);
    } catch {
      throw new Error("Stage agent failed to launch");
    }
    const iterator = lines(process.output)[Symbol.asyncIterator]();
    let closed: Promise<void> | undefined;
    const close = () =>
      (closed ??= process.close().catch(() => {
        throw new Error("Stage agent cleanup failed");
      }));
    const next = async () => {
      try {
        const item = await iterator.next();
        if (item.done) throw new Error("Stage agent disconnected");
        return redactor.json(agentMessageSchema.parse(JSON.parse(item.value)));
      } catch {
        throw new Error("Invalid stage agent response or disconnected");
      }
    };
    const abort = () => {
      void close().catch(() => {});
    };
    signal?.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ready = await Promise.race([
        next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Stage agent startup timed out")), 30_000);
          timer.unref();
        }),
      ]);
      if (ready.kind !== "ready") throw new Error("Stage agent failed to start");
      signal?.throwIfAborted();
    } catch (error) {
      signal?.removeEventListener("abort", abort);
      await close();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    let active = false;
    return {
      async *turn(instruction, turnSignal) {
        if (closed || active) throw new Error("Stage agent session is closed or busy");
        active = true;
        turnSignal?.addEventListener("abort", abort, { once: true });
        try {
          turnSignal?.throwIfAborted();
          if (instruction.length > 1_048_576)
            throw new Error("Stage agent instruction exceeds size limit");
          await process.send(JSON.stringify({ instruction }) + "\n");
          while (true) {
            const event = await next();
            if (event.kind === "ready") throw new Error("Unexpected stage agent response");
            yield event;
            if (event.kind === "turn_end") break;
          }
        } catch {
          await close();
          yield {
            kind: "turn_end",
            reason: "error",
            message: "Stage agent disconnected or canceled",
          };
        } finally {
          active = false;
          turnSignal?.removeEventListener("abort", abort);
          if (closed) signal?.removeEventListener("abort", abort);
        }
      },
      async close() {
        signal?.removeEventListener("abort", abort);
        await close();
      },
    };
  }
}
async function* lines(output: AsyncIterable<string>) {
  let pending = "";
  for await (const chunk of output) {
    pending += chunk;
    let index: number;
    while ((index = pending.indexOf("\n")) >= 0) {
      if (index > 1_048_576) throw new Error("Stage agent response exceeds size limit");
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (line) yield line;
    }
    if (pending.length > 1_048_576) throw new Error("Stage agent response exceeds size limit");
  }
  if (pending) throw new Error("Incomplete stage agent response");
}
