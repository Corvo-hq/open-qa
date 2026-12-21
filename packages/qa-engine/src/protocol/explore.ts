import { z } from "zod";
import type { RunEvent } from "./events";

const line = z.string().trim().min(1).max(400);
export const findingInputSchema = z.strictObject({
  view: z.string().trim().min(1).max(128),
  title: line,
  category: z.enum(["functional", "usability", "accessibility", "performance", "content", "other"]),
  severity: z.enum(["low", "medium", "high"]),
  steps: z.array(line).min(1).max(8),
  expected: line,
  actual: line,
});
export const explorationSchema = z.strictObject({
  finishedAt: z.number().int().nonnegative(),
  stop: z.enum(["completed", "steps", "time", "canceled", "error"]),
  findings: z
    .array(
      findingInputSchema.extend({
        seq: z.number().int().positive(),
        t: z.number().int().nonnegative(),
        replay: z.strictObject({
          from: z.number().int().nonnegative(),
          to: z.number().int().nonnegative(),
        }),
        shot: z.string().optional(),
        events: z.array(z.number().int().positive()).max(32),
      })
    )
    .max(64),
});
export type Exploration = z.infer<typeof explorationSchema>;

/** References are supplied by the stage, never by the actor. */
export function exploreFindings(events: readonly RunEvent[]): Exploration["findings"] {
  const result: Exploration["findings"] = [];
  const seen = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (event.kind !== "action" || event.tool !== "report_finding" || !event.ok) continue;
    const parsed = findingInputSchema.safeParse(event.args);
    if (!parsed.success) continue;
    const finding = parsed.data;
    const key = JSON.stringify([
      finding.view,
      finding.category,
      finding.title.normalize("NFKC").toLowerCase().replace(/\s+/g, " "),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    const evidence: number[] = [];
    let actionStart: number | undefined;
    for (let i = index; i >= 0 && evidence.length < 32; i--) {
      const previous = events[i]!;
      if (event.t - previous.t > 30000) break;
      if (
        actionStart === undefined &&
        previous.kind === "action" &&
        previous.view === event.view &&
        previous.tool.startsWith("web_")
      ) {
        actionStart = Math.max(0, event.t - 30000, previous.t - previous.ms);
      }
      if (
        previous.view === event.view &&
        ["action", "network", "console", "page_error", "web_evidence"].includes(previous.kind)
      )
        evidence.push(previous.seq);
    }
    result.push({
      ...finding,
      seq: event.seq,
      t: event.t,
      replay: { from: actionStart ?? event.t, to: event.t },
      ...(event.shot && { shot: event.shot }),
      events: evidence.reverse(),
    });
  }
  return result;
}
