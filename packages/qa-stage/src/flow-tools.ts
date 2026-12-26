import { z } from "zod";
import { flowToolNames } from "@corvo/qa-engine/protocol";
import { MAX_FLOW_TEXT_CHARS } from "./tool-limits";
import type { ToolCommand } from "./surface-adapter";

export function flowTools(): ToolCommand[] {
  return [
    {
      name: flowToolNames[0],
      description: "Signal that the current step is ready for conductor checks",
      scope: "actor",
      inputSchema: z.strictObject({
        mismatch: z
          .string()
          .max(MAX_FLOW_TEXT_CHARS)
          .refine(
            (value) =>
              value === "" || (value.trim().length > 0 && !/^(none|n\/a)$/i.test(value.trim())),
            "Use an empty string for no mismatch, or describe the discrepancy"
          )
          .describe(
            "What differed from the requested behavior? Empty string if everything matched. Required for Playwright recordings."
          )
          .optional(),
        note: z.string().max(MAX_FLOW_TEXT_CHARS).trim().min(1).optional(),
      }),
      execute: async (args) => ({ data: { status: "done", ...args } }),
    },
    {
      name: flowToolNames[1],
      description: "Signal that the current step cannot continue; provide a reason",
      scope: "actor",
      inputSchema: z.strictObject({ reason: z.string().max(MAX_FLOW_TEXT_CHARS).trim().min(1) }),
      execute: async (args) => ({ data: { status: "blocked", ...args } }),
    },
  ];
}
