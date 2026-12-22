import { z } from "zod";

export const RUN_RESULTS = [
  "explored",
  "passed",
  "failed",
  "error",
  "inconclusive",
  "canceled",
  "incomplete",
  "unknown",
] as const;
export const RUN_DATES = [
  { value: "1d", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
] as const;
const text = z.string().max(256).default("");
const cursorSchema = z.object({
  startedAt: z.number().safe().nonnegative(),
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
});
const schema = z.object({
  q: text,
  flow: text,
  target: text,
  missingTarget: z.literal("1").optional(),
  result: z.enum(RUN_RESULTS).or(z.literal("")).default(""),
  date: z.enum(["1d", "7d", "30d", ""]).default(""),
  cursor: z.string().max(512).optional(),
  since: z
    .string()
    .regex(/^(0|[1-9]\d{0,15})$/)
    .transform(Number)
    .pipe(z.number().safe().nonnegative())
    .optional(),
});
export type RunsQuery = z.infer<typeof schema>;
export type RunCursor = z.infer<typeof cursorSchema>;
export function decodeCursor(value: string): RunCursor {
  try {
    return cursorSchema.parse(JSON.parse(value));
  } catch {
    throw new Error("Invalid runs query");
  }
}
export function parseRunsQuery(params: URLSearchParams): RunsQuery {
  try {
    for (const key of Object.keys(schema.shape))
      if (params.getAll(key).length > 1) throw new Error();
    const query = schema.parse(Object.fromEntries(params));
    if (query.target && query.missingTarget) throw new Error();
    if (query.cursor !== undefined) decodeCursor(query.cursor);
    if (query.date && query.cursor && query.since === undefined) throw new Error();
    return query;
  } catch {
    throw new Error("Invalid runs query");
  }
}
export function runsSearch(query: RunsQuery): string {
  return new URLSearchParams(
    Object.entries(query)
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => [key, String(value)])
  ).toString();
}
