import type { AgentEvent, AgentRuntime, AgentSession, AgentStartOptions } from "../ports";
import { DEFAULT_MODEL_ACCESS, type ToolResult } from "../protocol";

type ToolCall = Extract<AgentEvent, { kind: "tool_call" }>;
export type ScriptedToolHandler = (call: ToolCall, signal?: AbortSignal) => Promise<ToolResult>;
export type TurnScript = readonly AgentEvent[];

export class ScriptedSession implements AgentSession {
  readonly instructions: string[] = [];
  closed = false;
  private turnIndex = 0;
  private active = false;
  private readonly closedController = new AbortController();
  constructor(
    private readonly scripts: readonly TurnScript[],
    private readonly onToolCall?: ScriptedToolHandler
  ) {}

  async *turn(instruction: string, signal?: AbortSignal): AsyncIterable<AgentEvent> {
    if (this.closed) throw new Error("Session is closed");
    if (this.active) throw new Error("Session already has an active turn");
    const script = this.scripts[this.turnIndex++];
    if (!script) throw new Error("No scripted turn remaining");
    this.active = true;
    this.instructions.push(instruction);
    const turnSignal = AbortSignal.any([this.closedController.signal, ...(signal ? [signal] : [])]);
    let usage = false;
    try {
      for (const item of script) {
        if (turnSignal.aborted) break;
        const event = structuredClone(item);
        if (event.kind === "tool_call" && this.onToolCall) {
          try {
            event.result = await this.invokeTool(event, turnSignal);
          } catch (error) {
            // The handler has already been invoked and may have performed side effects.
            if (turnSignal.aborted) yield event;
            if (!usage) yield { kind: "usage", inputTokens: 0, outputTokens: 0 };
            yield {
              kind: "turn_end",
              reason: "error",
              message: error instanceof Error ? error.message : "Tool failed",
            };
            return;
          }
        }
        if (event.kind === "usage") usage = true;
        if (event.kind === "turn_end" && !usage) {
          yield { kind: "usage", inputTokens: 0, outputTokens: 0 };
          usage = true;
        }
        yield event;
        if (event.kind === "turn_end") return;
      }
      if (!usage) yield { kind: "usage", inputTokens: 0, outputTokens: 0 };
      yield turnSignal.aborted
        ? { kind: "turn_end", reason: "error", message: "Turn canceled" }
        : { kind: "turn_end", reason: "done" };
    } finally {
      this.active = false;
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    this.closedController.abort();
  }
  private async invokeTool(call: ToolCall, signal: AbortSignal): Promise<ToolResult> {
    let onAbort: () => void = () => {};
    const canceled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error("Turn canceled"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([this.onToolCall!(call, signal), canceled]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export class ScriptedRuntime implements AgentRuntime {
  readonly id = "scripted";
  readonly starts: AgentStartOptions[] = [];
  readonly sessions: ScriptedSession[] = [];
  constructor(
    private readonly scripts: readonly TurnScript[],
    private readonly onToolCall?: ScriptedToolHandler
  ) {}
  async start(options: AgentStartOptions, signal?: AbortSignal): Promise<AgentSession> {
    signal?.throwIfAborted();
    this.starts.push(
      structuredClone({ ...options, access: options.access ?? DEFAULT_MODEL_ACCESS })
    );
    const session = new ScriptedSession(this.scripts, this.onToolCall);
    this.sessions.push(session);
    return session;
  }
}
