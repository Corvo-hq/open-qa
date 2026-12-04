import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import {
  SecretRedactor,
  type AgentEvent,
  type AgentImage,
  type AgentSession,
} from "@corvo/qa-engine";
import { jsonObjectSchema } from "@corvo/qa-engine/protocol";
import { piMessageCost, type PiPriceSnapshot } from "./pricing";
import type { PiEnvironment } from "./environment";

const recordSchema = z.object({ type: z.string() }).catchall(z.unknown());
const STDERR_LIMIT = 4096;
const toolSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  args: jsonObjectSchema,
});
const messageSchema = z.object({
  role: z.string(),
  model: z.string().max(200).optional(),
  provider: z.string().max(200).optional(),
  stopReason: z.string().optional(),
  errorMessage: z.string().optional(),
  content: z
    .array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())
    .optional(),
  usage: z
    .object({
      input: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
      cacheRead: z.number().int().nonnegative(),
      cacheWrite: z.number().int().nonnegative(),
    })
    .optional(),
});
export interface PiTimings {
  startupTimeoutMs: number;
  interruptGraceMs: number;
  closeGraceMs: number;
  killGraceMs: number;
}
class Events {
  private items: { event: AgentEvent; bytes: number }[] = [];
  private bytes = 0;
  private waiter?: (event: AgentEvent) => void;
  private finished = false;
  push(event: AgentEvent) {
    if (this.finished) return false;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(event);
      return true;
    }
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.items.length >= 2048 || this.bytes + bytes > 4 * 1024 * 1024) {
      return false;
    }
    this.items.push({ event, bytes });
    this.bytes += bytes;
    return true;
  }
  finish(terminal: AgentEvent, usage?: AgentEvent) {
    if (this.finished) return true;
    const fits = (!usage || this.push(usage)) && this.push(terminal);
    if (!fits) {
      this.items = [];
      this.bytes = 0;
      this.push({ kind: "turn_end", reason: "error", message: "Pi event queue exceeds limits" });
    }
    this.finished = true;
    return fits;
  }
  next(): Promise<AgentEvent> {
    const item = this.items.shift();
    if (item) {
      this.bytes -= item.bytes;
      return Promise.resolve(item.event);
    }
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
}
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class PiSession implements AgentSession {
  private allowed = new Set<string>();
  private current?: {
    queue: Events;
    reason: "done" | "blocked" | "error";
    message?: string;
    used: boolean;
    text: string;
    abort?: ReturnType<typeof setTimeout>;
  };
  private closing?: Promise<void>;
  private dead = false;
  private active = false;
  private initialized = false;
  private failure?: string;
  private pendingCost?: number;
  private pendingModelId?: string;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readonly ready: Promise<void>;
  private readonly exited: Promise<void>;
  private sequence = 0;
  private readonly redactor = new SecretRedactor("<redacted>");
  private stderr = "";
  constructor(
    private child: ChildProcessWithoutNullStreams,
    private environment: PiEnvironment,
    private timings: PiTimings,
    private toolFree: boolean,
    private prices?: PiPriceSnapshot
  ) {
    this.redactor.add(environment.secrets);
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    const drained = Promise.all(
      [child.stdout, child.stderr].map(
        (stream) => new Promise<void>((resolve) => stream.once("close", resolve))
      )
    );
    this.exited = new Promise((resolve) =>
      child.once("exit", () => {
        this.dead = true;
        this.signal("SIGKILL");
        void Promise.race([drained, delay(timings.killGraceMs)]).then(() => {
          try {
            child.stdout.destroy();
            this.fail(`Pi process exited (${child.exitCode ?? child.signalCode ?? "unknown"})`);
          } finally {
            resolve();
          }
        });
      })
    );
    child.stdin.on("error", () => this.fail("Pi input closed"));
    const stderrDecoder = new StringDecoder("utf8");
    const stderrRedactor = this.redactor.stream();
    const appendStderr = (text: string) => {
      this.stderr = (this.stderr + text).slice(-STDERR_LIMIT);
    };
    child.stderr.on("data", (chunk: Buffer) =>
      appendStderr(stderrRedactor.push(stderrDecoder.write(chunk)))
    );
    child.stderr.once("end", () => {
      appendStderr(stderrRedactor.push(stderrDecoder.end()));
      appendStderr(stderrRedactor.finish());
    });
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      if (buffer.length > 8 * 1024 * 1024) {
        this.fail("Pi RPC record exceeds limits");
        this.signal("SIGKILL");
        return;
      }
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          this.receive(recordSchema.parse(JSON.parse(line)));
        } catch {
          this.fail("Invalid Pi RPC event");
          this.signal("SIGKILL");
          return;
        }
      }
    });
  }
  async initialize(signal?: AbortSignal) {
    const timeout = setTimeout(
      () => this.fail("Pi startup timed out"),
      this.timings.startupTimeoutMs
    );
    const abort = () => this.fail("Pi startup canceled");
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      await this.ready;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
  private receive(record: z.infer<typeof recordSchema>) {
    if (this.failure) return;
    if (record.type === "qa_error") {
      this.fail("QA Pi initialization failed");
      return;
    }
    if (record.type === "qa_ready") {
      if (this.initialized) throw new Error("Repeated Pi initialization");
      this.initialized = true;
      const tools = z
        .array(z.string().regex(/^mcp__qa__[A-Za-z][A-Za-z0-9_]{0,127}$/))
        .max(256)
        .parse(record.tools);
      if (this.toolFree && tools.length) throw new Error("Tool-free Pi exposed tools");
      this.allowed = new Set(tools);
      this.readyResolve();
      return;
    }
    const turn = this.current;
    if (!turn) return;
    if (record.type === "qa_provider_response") {
      const response = z
        .object({
          modelId: z.string().min(1).optional(),
          costUsd: z.number().finite().nonnegative().optional(),
        })
        .parse(record);
      this.pendingModelId = response.modelId;
      if (response.costUsd !== undefined)
        this.pendingCost = (this.pendingCost ?? 0) + response.costUsd;
    }
    if (record.type === "tool_execution_start") {
      const call = toolSchema.parse(record);
      if (!this.allowed.has(call.toolName)) {
        this.fail("Pi attempted a tool outside QA MCP");
        this.signal("SIGKILL");
        return;
      }
      if (
        !this.push({
          kind: "tool_call",
          id: call.toolCallId,
          tool: call.toolName.slice("mcp__qa__".length),
          args: this.redactor.json(call.args),
        })
      )
        return;
      if (call.toolName === "mcp__qa__step_blocked") {
        turn.reason = "blocked";
        turn.message = typeof call.args.reason === "string" ? call.args.reason : "Step blocked";
      }
    }
    if (record.type === "message_start") turn.text = "";
    if (record.type === "message_update") {
      const delta = z
        .object({ type: z.string(), delta: z.string().optional() })
        .parse(record.assistantMessageEvent);
      if (delta.type === "text_delta" && delta.delta) {
        turn.text += delta.delta;
        if (turn.text.length > 1_048_576) throw new Error("Pi text exceeds limits");
      }
    }
    if (record.type === "message_end") {
      if (z.object({ role: z.string() }).parse(record.message).role !== "assistant") return;
      const message = messageSchema.parse(record.message);
      // Redact complete messages so secrets split across provider deltas cannot escape.
      const text =
        message.content
          ?.filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("") || turn.text;
      if (text && !this.push({ kind: "text", text: this.redact(text) })) return;
      turn.text = "";
      if (message.usage) {
        const costUsd =
          this.pendingCost ?? piMessageCost(this.prices, message.usage, this.pendingModelId);
        turn.used = true;
        if (
          !this.push({
            kind: "usage",
            inputTokens: message.usage.input,
            outputTokens: message.usage.output,
            cacheReadTokens: message.usage.cacheRead,
            cacheWriteTokens: message.usage.cacheWrite,
            model: {
              provider: this.redact(message.provider ?? this.environment.provider),
              model: message.model ? this.redact(message.model) : null,
              ...(this.pendingModelId && {
                deployment: this.redact(this.pendingModelId).slice(0, 200),
              }),
              parameters: { thinking: "off" },
              seed: "unsupported",
              billingVersion:
                this.pendingCost !== undefined
                  ? "litellm-response-cost-v1"
                  : costUsd !== undefined
                    ? "litellm-model-info-v1"
                    : null,
            },
            ...(costUsd !== undefined ? { costUsd } : { costUnknown: true as const }),
          })
        )
          return;
        this.pendingCost = undefined;
      }
      this.pendingModelId = undefined;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        turn.reason = "error";
        turn.message = message.errorMessage ?? "Pi turn failed";
      }
    }
    if (record.type === "response" && record.success === false) this.fail("Pi RPC command failed");
    if (record.type === "agent_settled") this.finish();
  }
  private fail(message: string) {
    const diagnostic = !this.initialized && this.stderr.trim() ? `: ${this.stderr.trim()}` : "";
    this.failure ??= `${message}${diagnostic}`;
    this.readyReject(new Error(this.failure));
    if (this.current) {
      this.current.reason = "error";
      this.current.message = this.failure;
      this.finish();
    }
  }
  private push(event: AgentEvent) {
    if (this.current?.queue.push(event)) return true;
    this.fail("Pi event queue exceeds limits");
    this.signal("SIGKILL");
    return false;
  }
  private finish() {
    const turn = this.current;
    if (!turn) return;
    // Detach before publishing: repeated EOF/error/abort callbacks cannot finish it twice.
    this.current = undefined;
    clearTimeout(turn.abort);
    const usage: AgentEvent | undefined =
      !turn.used || this.pendingCost !== undefined
        ? {
            kind: "usage",
            inputTokens: 0,
            outputTokens: 0,
            ...(this.pendingCost !== undefined ? { costUsd: this.pendingCost } : {}),
          }
        : undefined;
    this.pendingCost = undefined;
    this.pendingModelId = undefined;
    const fits = turn.queue.finish(
      {
        kind: "turn_end",
        reason: turn.reason,
        ...(turn.message ? { message: this.redact(turn.message) } : {}),
      },
      usage
    );
    if (!fits) {
      this.failure = "Pi event queue exceeds limits";
      this.signal("SIGKILL");
    }
  }
  private write(record: object) {
    if (!this.dead && !this.child.stdin.destroyed)
      this.child.stdin.write(`${JSON.stringify({ id: String(++this.sequence), ...record })}\n`);
  }
  private cancel() {
    const turn = this.current;
    if (!turn || turn.abort) return;
    turn.reason = "error";
    turn.message = "Turn canceled";
    this.write({ type: "abort" });
    turn.abort = setTimeout(() => {
      this.fail("Turn canceled");
      this.signal("SIGKILL");
    }, this.timings.interruptGraceMs);
  }
  async *turn(
    instruction: string,
    signal?: AbortSignal,
    images?: readonly AgentImage[]
  ): AsyncIterable<AgentEvent> {
    if (this.closing) throw new Error("Session is closed");
    if (this.active) throw new Error("Session already has an active turn");
    if (signal?.aborted || this.failure || this.dead) {
      yield { kind: "usage", inputTokens: 0, outputTokens: 0 };
      yield {
        kind: "turn_end",
        reason: "error",
        message: signal?.aborted ? "Turn canceled" : (this.failure ?? "Pi exited"),
      };
      return;
    }
    this.active = true;
    const queue = new Events();
    this.current = { queue, reason: "done", used: false, text: "" };
    const abort = () => this.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    this.write({
      type: "prompt",
      message: instruction,
      ...(images?.length ? { images: images.map((image) => ({ type: "image", ...image })) } : {}),
    });
    try {
      for (;;) {
        const event = await queue.next();
        yield event;
        if (event.kind === "turn_end") return;
      }
    } finally {
      this.active = false;
      signal?.removeEventListener("abort", abort);
      if (this.current?.queue === queue) await this.close();
    }
  }
  close(): Promise<void> {
    return (this.closing ??= Promise.resolve().then(() => this.shutdown()));
  }
  private signal(signal: NodeJS.Signals) {
    if (!this.child.pid) return;
    try {
      process.kill(-this.child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  private async shutdown() {
    this.cancel();
    this.child.stdin.end();
    if (!this.dead) await Promise.race([this.exited, delay(this.timings.closeGraceMs)]);
    if (!this.dead) {
      this.signal("SIGTERM");
      await Promise.race([this.exited, delay(this.timings.killGraceMs)]);
    }
    this.signal("SIGKILL");
    await Promise.race([this.exited, delay(this.timings.killGraceMs)]);
    this.fail("Session is closed");
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    const deadline = Date.now() + this.timings.killGraceMs;
    while (this.child.pid && Date.now() < deadline) {
      try {
        process.kill(-this.child.pid, 0);
      } catch {
        break;
      }
      await delay(10);
    }
    await this.environment.dispose();
  }
  private redact(text: string) {
    return this.redactor.text(text);
  }
}
