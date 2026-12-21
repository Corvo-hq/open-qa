import { z } from "zod";
import type { Tariff } from "./ledger";

const count = z.number().int().nonnegative();
const anthropic = z.object({
  input_tokens: count,
  output_tokens: count,
  cache_read_input_tokens: count.nullish(),
  cache_creation_input_tokens: count.nullish(),
});
const responses = z.object({
  input_tokens: count,
  output_tokens: count,
  input_tokens_details: z.object({ cached_tokens: count }).optional(),
});
const chat = z.object({
  prompt_tokens: count,
  completion_tokens: count,
  prompt_tokens_details: z.object({ cached_tokens: count.optional() }).optional(),
});
export type Route = "messages" | "responses" | "chat/completions";
export function usageCost(route: Route, usage: unknown, price: Tariff) {
  // Some compatible gateways include the final charge in terminal usage instead of a header.
  if (usage && typeof usage === "object" && "cost" in usage && usage.cost != null) {
    const usd = z.number().nonnegative().parse(usage.cost);
    return BigInt(count.parse(Math.ceil(usd * 1e9)));
  }
  let input,
    output,
    read,
    write = 0;
  if (route === "messages") {
    const u = anthropic.parse(usage);
    input = u.input_tokens;
    output = u.output_tokens;
    read = u.cache_read_input_tokens ?? 0;
    write = u.cache_creation_input_tokens ?? 0;
  } else if (route === "responses") {
    const u = responses.parse(usage);
    read = u.input_tokens_details?.cached_tokens ?? 0;
    input = u.input_tokens - read;
    output = u.output_tokens;
  } else {
    const u = chat.parse(usage);
    read = u.prompt_tokens_details?.cached_tokens ?? 0;
    input = u.prompt_tokens - read;
    output = u.completion_tokens;
  }
  if (input < 0) throw new Error("Invalid provider usage");
  return (
    BigInt(input) * BigInt(price.input_cost_per_token) +
    BigInt(output) * BigInt(price.output_cost_per_token) +
    BigInt(read) * BigInt(price.cache_read_input_token_cost) +
    BigInt(write) * BigInt(price.cache_creation_input_token_cost)
  );
}

// Only terminal events can release a reservation. Anthropic output usage is cumulative.
export class StreamingUsage {
  private partial?: Record<string, unknown>;
  private finalUsage?: unknown;
  private done = false;
  truncated = false;
  constructor(private route: Route) {}
  event(block: string) {
    const data = block
      .split(/\r?\n/)
      .filter((s) => s.startsWith("data:"))
      .map((s) => s.slice(5).trimStart())
      .join("\n");
    if (!data) return;
    if (data === "[DONE]") {
      if (this.route === "chat/completions") this.done = true;
      return;
    }
    const e = JSON.parse(data);
    if (this.route === "messages") {
      if (e.type === "message_start") this.partial = e.message.usage;
      if (e.type === "message_delta" && this.partial && e.usage?.output_tokens !== undefined) {
        this.finalUsage = { ...this.partial, ...e.usage };
        this.truncated = e.delta?.stop_reason === "max_tokens";
      }
      if (e.type === "message_stop") this.done = true;
    } else if (this.route === "responses") {
      if (e.type === "response.completed" || e.type === "response.incomplete") {
        this.finalUsage = e.response.usage;
        this.done = true;
        this.truncated = e.type === "response.incomplete";
      }
    } else {
      if (e.usage) this.finalUsage = e.usage;
      if (e.choices?.some((c: { finish_reason?: string }) => c.finish_reason === "length"))
        this.truncated = true;
    }
  }
  usage() {
    return this.done ? this.finalUsage : undefined;
  }
}
