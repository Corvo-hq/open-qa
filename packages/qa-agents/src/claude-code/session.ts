import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { AgentEvent, AgentSession, AgentImage } from "@corvo/qa-engine";
import type { IsolatedEnvironment } from "./environment";
import { initViolation, parseStreamLine, TurnNormalizer, type StreamMessage } from "./stream";

export interface SessionTimings {
  // How long an interrupted turn may take to return its result before the process is killed.
  interruptGraceMs: number;
  // After stdin closes, before SIGTERM; then before SIGKILL.
  closeGraceMs: number;
  killGraceMs: number;
}

const STDERR_LIMIT = 4000;
const ABORTED = Symbol("aborted");

class MessageQueue {
  private readonly items: StreamMessage[] = [];
  private waiter: ((message: StreamMessage | undefined) => void) | undefined;
  private ended = false;
  push(message: StreamMessage): void {
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(message);
    } else this.items.push(message);
  }
  end(): void {
    this.ended = true;
    this.waiter?.(undefined);
    this.waiter = undefined;
  }
  // Resolves undefined once the process has exited and every message was read.
  next(): Promise<StreamMessage | undefined> {
    const queued = this.items.shift();
    if (queued || this.ended) return Promise.resolve(queued);
    return new Promise((resolve) => (this.waiter = resolve));
  }
}

function abortPromise(signal: AbortSignal): { promise: Promise<typeof ABORTED>; dispose(): void } {
  let onAbort = () => {};
  const promise = new Promise<typeof ABORTED>((resolve) => {
    onAbort = () => resolve(ABORTED);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

function delay(ms: number): { promise: Promise<void>; cancel(): void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  return { promise, cancel: () => clearTimeout(timer) };
}

export class ClaudeCodeSession implements AgentSession {
  private resolvedModel: string | null = null;
  private runtimeVersion: string | null = null;
  get model() {
    return {
      provider: "anthropic",
      model: this.resolvedModel,
      seed: "unsupported" as const,
      billingVersion: this.runtimeVersion
        ? `claude-code:${this.runtimeVersion}:total_cost_usd`
        : null,
    };
  }
  private readonly queue = new MessageQueue();
  private readonly closedController = new AbortController();
  private readonly exited: Promise<void>;
  private stderr = "";
  private exitDetail: string | undefined;
  private totalCostUsd = 0;
  private active = false;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly environment: IsolatedEnvironment,
    private readonly timings: SessionTimings,
    private readonly metered = true
  ) {
    // Writes after an exit fail with EPIPE; the exit itself is reported by the turn.
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_LIMIT);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const message = parseStreamLine(line);
      if (message) {
        if (message.type === "system" && message.subtype === "init") {
          this.resolvedModel = message.model ? this.redact(message.model) : null;
          const runtimeVersion = message.claude_code_version ?? message.version;
          this.runtimeVersion = runtimeVersion ? this.redact(runtimeVersion).slice(0, 100) : null;
        }
        this.queue.push(message);
      }
    });
    const stdoutClosed = new Promise<void>((resolve) => lines.once("close", resolve));
    this.exited = new Promise((resolve) =>
      child.once("exit", (code, signal) => {
        this.exitDetail = signal ? `signal ${signal}` : `code ${code}`;
        const drain = delay(timings.killGraceMs);
        void Promise.race([stdoutClosed, drain.promise]).then(async () => {
          drain.cancel();
          // Without its leader the group is done; a descendant holding the inherited
          // stdout would otherwise keep it open and the session waiting forever.
          this.signalGroup("SIGKILL");
          child.stdout.destroy();
          await this.groupGone(timings.killGraceMs);
          this.queue.end();
          resolve();
        });
      })
    );
  }

  // Leader of the process group that holds Claude Code and everything it started.
  get pid(): number {
    return this.child.pid!;
  }

  async *turn(
    instruction: string,
    signal?: AbortSignal,
    images?: readonly AgentImage[]
  ): AsyncIterable<AgentEvent> {
    // CLI diagnostics (error results, stderr) may echo a credential; nothing leaves unmasked.
    for await (const event of this.events(instruction, signal, images)) {
      if (event.kind === "text") yield { ...event, text: this.redact(event.text) };
      else if (event.kind === "turn_end" && event.message)
        yield { ...event, message: this.redact(event.message) };
      else yield event;
    }
  }

  private async *events(
    instruction: string,
    signal?: AbortSignal,
    images?: readonly AgentImage[]
  ): AsyncGenerator<AgentEvent> {
    if (this.closing) throw new Error("Session is closed");
    if (this.active) throw new Error("Session already has an active turn");
    this.active = true;
    const turnSignal = AbortSignal.any([this.closedController.signal, ...(signal ? [signal] : [])]);
    const normalizer = new TurnNormalizer(this.totalCostUsd, this.metered);
    const aborted = abortPromise(turnSignal);
    try {
      if (turnSignal.aborted) {
        yield normalizer.usage();
        yield this.canceledEnd();
        return;
      }
      if (this.exitDetail) {
        yield normalizer.usage();
        yield { kind: "turn_end", reason: "error", message: this.exitMessage() };
        return;
      }
      this.write({
        type: "user",
        message: {
          role: "user",
          content: images?.length
            ? [
                { type: "text", text: instruction },
                ...images.map((image) => ({
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: image.mimeType,
                    data: image.data,
                  },
                })),
              ]
            : instruction,
        },
      });
      for (;;) {
        const next = turnSignal.aborted
          ? ABORTED
          : await Promise.race([this.queue.next(), aborted.promise]);
        if (next === ABORTED || turnSignal.aborted) {
          yield* this.cancel(normalizer);
          return;
        }
        if (!next) {
          yield* normalizer.flushPending();
          yield normalizer.usage();
          yield { kind: "turn_end", reason: "error", message: this.exitMessage() };
          return;
        }
        const violation = initViolation(next, this.environment.toolMode);
        if (violation) {
          await this.terminate();
          yield* normalizer.flushPending();
          yield normalizer.usage();
          yield { kind: "turn_end", reason: "error", message: violation };
          return;
        }
        if (next.type === "result") this.totalCostUsd = normalizer.totalCostUsd(next);
        for (const event of normalizer.push(next)) yield event;
        if (next.type === "result") return;
      }
    } finally {
      aborted.dispose();
      this.active = false;
    }
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    this.closedController.abort();
    this.child.stdin.end();
    await this.terminate(this.timings.closeGraceMs);
    await this.environment.dispose();
  }

  // Asks Claude Code to stop the turn so the session survives; kills it if it does not answer.
  private async *cancel(normalizer: TurnNormalizer): AsyncGenerator<AgentEvent> {
    yield* normalizer.flushPending();
    if (!this.closing && !this.exitDetail) {
      this.write({
        type: "control_request",
        request_id: randomUUID(),
        request: { subtype: "interrupt" },
      });
      const timeout = delay(this.timings.interruptGraceMs);
      const result = await this.drainUntilResult(timeout.promise);
      timeout.cancel();
      if (result) {
        this.totalCostUsd = normalizer.totalCostUsd(result);
        yield normalizer.usage(result);
        yield this.canceledEnd();
        return;
      }
      await this.terminate();
    }
    yield normalizer.usage();
    yield this.canceledEnd();
  }

  private async drainUntilResult(deadline: Promise<void>): Promise<StreamMessage | undefined> {
    const expired = deadline.then(() => undefined);
    for (;;) {
      const next = await Promise.race([this.queue.next(), expired]);
      if (!next || next.type === "result") return next;
    }
  }

  private canceledEnd(): AgentEvent {
    return {
      kind: "turn_end",
      reason: "error",
      message: this.closing ? "Session closed" : "Turn canceled",
    };
  }

  // Ends the whole process tree: graceful wait, then SIGTERM, then SIGKILL to the group.
  private async terminate(graceMs = 0): Promise<void> {
    if (!this.exitDetail && graceMs > 0) await this.waitExit(graceMs);
    if (!this.exitDetail) {
      this.signalGroup("SIGTERM");
      await this.waitExit(this.timings.killGraceMs);
    }
    if (!this.exitDetail) this.signalGroup("SIGKILL");
    // Bounded: the exit handler kills what is left of the group and stops waiting on stdout.
    await this.exited;
  }

  private async waitExit(ms: number): Promise<void> {
    const timeout = delay(ms);
    await Promise.race([this.exited, timeout.promise]);
    timeout.cancel();
  }

  // A signal is delivered asynchronously, so killed members can linger for a moment.
  private async groupGone(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      try {
        process.kill(-this.pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
        throw error;
      }
      await delay(10).promise;
    }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    try {
      process.kill(-this.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  private write(message: object): void {
    if (this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private exitMessage(): string {
    // Masked before the tail is cut, so a cut cannot leave part of a secret behind.
    const stderr = this.redact(this.stderr.trim());
    return `Claude Code exited (${this.exitDetail ?? "unknown"})${stderr ? `: ${stderr.slice(-500)}` : ""}`;
  }

  private redact(text: string): string {
    let masked = text;
    for (const secret of this.environment.secrets) masked = masked.split(secret).join("<redacted>");
    return masked;
  }
}
