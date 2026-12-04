import type { AgentEvent } from "@corvo/qa-engine";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import { z } from "zod";

export const QA_SERVER = "qa";
export const QA_TOOL_PREFIX = `mcp__${QA_SERVER}__`;
export const BLOCKED_TOOL = "step_blocked";

const contentBlockSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.unknown().optional(),
  tool_use_id: z.string().optional(),
  is_error: z.boolean().optional().catch(undefined),
  content: z
    .union([z.string(), z.array(z.looseObject({ text: z.string().optional() }))])
    .optional()
    .catch(undefined),
});
const usageSchema = z.looseObject({
  input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  cache_read_input_tokens: z.number().optional(),
  cache_creation_input_tokens: z.number().optional(),
});
// Only the fields the adapter reads; Claude Code adds fields between releases.
export const streamMessageSchema = z.looseObject({
  type: z.string(),
  subtype: z.string().optional(),
  model: z.string().max(200).optional(),
  claude_code_version: z.string().max(100).optional(),
  version: z.string().max(200).optional(),
  tools: z.array(z.string()).optional(),
  mcp_servers: z.array(z.looseObject({ name: z.string(), status: z.string() })).optional(),
  message: z.looseObject({ content: z.array(contentBlockSchema).optional() }).optional(),
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  errors: z.array(z.string()).optional(),
  usage: usageSchema.optional(),
  // Cumulative for the whole process, not this turn.
  total_cost_usd: z.number().optional(),
  tool_result_meta: z
    .array(
      z.looseObject({
        id: z.string(),
        non_execution_kind: z.string().optional(),
      })
    )
    .optional(),
});
export type StreamMessage = z.infer<typeof streamMessageSchema>;

export function parseStreamLine(line: string): StreamMessage | undefined {
  if (!line.trim()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = streamMessageSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// The clean room depends on this: Claude Code must expose only the qa server's tools.
export function initViolation(message: StreamMessage, toolMode?: "none"): string | undefined {
  if (message.type !== "system" || message.subtype !== "init") return undefined;
  if (toolMode === "none")
    return message.tools?.length || message.mcp_servers?.length
      ? "Tool-free session exposed tools or MCP servers"
      : undefined;
  const outside = (message.tools ?? []).filter((tool) => !tool.startsWith(QA_TOOL_PREFIX));
  if (outside.length > 0)
    return `Claude Code exposed tools outside the ${QA_SERVER} MCP server: ${outside.join(", ")}`;
  const servers = message.mcp_servers ?? [];
  const others = servers.filter((server) => server.name !== QA_SERVER);
  if (others.length > 0)
    return `Claude Code connected MCP servers other than ${QA_SERVER}: ${others.map((server) => server.name).join(", ")}`;
  const qa = servers.find((server) => server.name === QA_SERVER);
  if (!qa || qa.status === "failed" || qa.status === "needs-auth")
    return `The ${QA_SERVER} MCP server did not connect (${qa?.status ?? "missing"})`;
  return undefined;
}

const BUDGET_SUBTYPES = new Set(["error_max_turns", "error_max_budget_usd"]);
const count = (value: number | undefined) => Math.max(0, Math.round(value ?? 0));

function toolArgs(input: unknown): JsonObject {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? (input as JsonObject)
    : {};
}

// Claude Code's answer to a call naming a tool it does not have; nothing ran.
function notFound(content: string | { text?: string }[] | undefined, name: string): boolean {
  const text =
    typeof content === "string" ? content : (content ?? []).map((part) => part.text ?? "").join("");
  return text.trim().startsWith(`<tool_use_error>Error: No such tool available: ${name}`);
}

export class TurnNormalizer {
  private blocked: string | undefined | null = null;
  private readonly pending = new Map<string, Extract<AgentEvent, { kind: "tool_call" }>>();
  private readonly seen = new Set<string>();
  constructor(
    private readonly previousTotalCostUsd: number,
    private readonly metered = true
  ) {}

  push(message: StreamMessage): AgentEvent[] {
    if (message.type === "assistant") return this.assistant(message);
    if (message.type === "user") {
      const events: AgentEvent[] = [];
      for (const block of message.message?.content ?? []) {
        if (block.type !== "tool_result" || !block.tool_use_id) continue;
        const call = this.pending.get(block.tool_use_id);
        if (!call) continue;
        this.pending.delete(block.tool_use_id);
        const rejected =
          message.tool_result_meta?.some(
            (meta) => meta.id === block.tool_use_id && !!meta.non_execution_kind
          ) ||
          (block.is_error === true && notFound(block.content, `${QA_TOOL_PREFIX}${call.tool}`));
        if (rejected) events.push({ ...call, executed: false });
        else events.push(this.recordExecuted(call));
      }
      return events;
    }
    if (message.type !== "result") return [];
    return [...this.flushPending(), this.usage(message), this.end(message)];
  }

  // Missing tool results are ambiguous: keep waiting for their stage actions.
  flushPending(): AgentEvent[] {
    const events = [...this.pending.values()].map((call) => this.recordExecuted(call));
    this.pending.clear();
    return events;
  }

  totalCostUsd(message: StreamMessage): number {
    return message.total_cost_usd ?? this.previousTotalCostUsd;
  }

  usage(message?: StreamMessage): AgentEvent {
    const usage = message?.usage ?? {};
    const total = message?.total_cost_usd;
    return {
      kind: "usage",
      inputTokens: count(usage.input_tokens),
      outputTokens: count(usage.output_tokens),
      ...(usage.cache_read_input_tokens !== undefined && {
        cacheReadTokens: count(usage.cache_read_input_tokens),
      }),
      ...(usage.cache_creation_input_tokens !== undefined && {
        cacheWriteTokens: count(usage.cache_creation_input_tokens),
      }),
      ...(this.metered &&
        total !== undefined && {
          costUsd: Math.max(0, total - this.previousTotalCostUsd),
        }),
    };
  }

  private assistant(message: StreamMessage): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const block of message.message?.content ?? []) {
      if (block.type === "text" && block.text) events.push({ kind: "text", text: block.text });
      if (block.type !== "tool_use" || !block.name) continue;
      const qaTool = block.name.startsWith(QA_TOOL_PREFIX);
      const tool = qaTool ? block.name.slice(QA_TOOL_PREFIX.length) : block.name;
      const args = toolArgs(block.input);
      if (block.id && this.seen.has(block.id)) continue;
      if (block.id) this.seen.add(block.id);
      const call = { kind: "tool_call" as const, id: block.id ?? "", tool, args };
      if (block.id && qaTool) this.pending.set(block.id, call);
      else events.push(qaTool ? this.recordExecuted(call) : call);
    }
    return events;
  }

  private recordExecuted(call: Extract<AgentEvent, { kind: "tool_call" }>): AgentEvent {
    if (call.tool === BLOCKED_TOOL)
      this.blocked = typeof call.args.reason === "string" ? call.args.reason : undefined;
    return call;
  }

  private end(message: StreamMessage): AgentEvent {
    const subtype = message.subtype ?? "success";
    const failure = message.is_error || subtype !== "success";
    if (!failure && this.blocked !== null)
      return {
        kind: "turn_end",
        reason: "blocked",
        ...(this.blocked !== undefined && { message: this.blocked }),
      };
    if (!failure) return { kind: "turn_end", reason: "done" };
    const detail = message.errors?.join("; ") || message.result || subtype;
    return {
      kind: "turn_end",
      reason: BUDGET_SUBTYPES.has(subtype) ? "budget" : "error",
      message: detail,
    };
  }
}
