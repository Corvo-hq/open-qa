import { z } from "zod";
import {
  jsonObjectSchema,
  modelAccessSchema,
  toolResultSchema,
  usageSchema,
} from "@corvo/qa-engine/protocol";

export const agentEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string() }),
  z.strictObject({
    kind: z.literal("tool_call"),
    id: z.string(),
    tool: z.string(),
    args: jsonObjectSchema,
    result: toolResultSchema.optional(),
    executed: z.literal(false).optional(),
  }),
  usageSchema.extend({ kind: z.literal("usage") }),
  z.strictObject({
    kind: z.literal("turn_end"),
    reason: z.enum(["done", "blocked", "budget", "error"]),
    message: z.string().optional(),
  }),
]);
export const agentMessageSchema = z.union([
  z.strictObject({ kind: z.literal("ready") }),
  agentEventSchema,
]);
export const agentStartSchema = z.strictObject({
  actor: z.string().min(1),
  toolMode: z.literal("none").optional(),
  mcp: z.strictObject({ url: z.url(), token: z.string().min(1) }),
  system: z.string(),
  access: modelAccessSchema,
  model: z.string().optional(),
  maxBudgetUsd: z.number().positive().optional(),
});
