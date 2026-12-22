import { z } from "zod";
import { findingSchema } from "./reviewer";

const line = z.string().trim().min(1).max(400);
export const findingInputSchema = findingSchema.pick({ severity: true, category: true }).extend({
  view: z.string().min(1).max(128),
  title: line,
  reproductionSteps: z.array(line).min(1).max(8),
  expected: line,
  description: line,
});
export const explorationSchema = z.strictObject({
  warnings: z.array(z.string()).optional(),
  finishedAt: z.number().int().nonnegative(),
  stop: z.enum(["completed", "steps", "time", "usd", "canceled", "error"]),
});
export type Exploration = z.infer<typeof explorationSchema>;
