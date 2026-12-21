import { z } from "zod";
import type { RunEvent } from "./events";
import { findingSchema, type Finding } from "./reviewer";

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
const severity = { low: 1, medium: 2, high: 3 };
type Action = Extract<RunEvent, { kind: "action" }>;
export function exploreFindings(events: readonly RunEvent[]): Finding[] {
  const findings = new Map<string, Finding>();
  const actions = new Map<string, Action>();
  const paths = new Map<string, string>();
  for (const [index, event] of events.entries()) {
    if (!event.view) continue;
    if (event.kind === "view_opened") paths.set(event.view, new URL(event.url).pathname);
    if (event.kind === "action" && event.tool.startsWith("web_")) actions.set(event.view, event);
    if (event.kind !== "action" || event.tool !== "report_finding" || !event.ok) continue;
    const parsed = findingInputSchema.safeParse(event.args);
    if (!parsed.success) continue;
    const { view, ...input } = parsed.data;
    const action = actions.get(view);
    const target = action?.target;
    const element =
      target?.layer === "semantic" &&
      target.role !== "document" &&
      [target.role, target.name, target.label].filter(Boolean).join(" ");

    const fingerprint = JSON.stringify([
      action?.data?.pagePath ?? paths.get(view) ?? "/",
      element || "",
      input.title
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim(),
    ]);
    const previous = findings.get(fingerprint);
    if (previous) {
      if (severity[input.severity] > severity[previous.severity])
        previous.severity = input.severity;
      continue;
    }
    const seqs = new Set<number>([event.seq]);
    if (action) seqs.add(action.seq);
    for (let i = index - 1; i >= 0 && seqs.size < 32; i--) {
      const e = events[i]!;
      if (event.t - e.t > 30000) break;
      if (
        e.view === view &&
        ["action", "console", "page_error", "web_evidence", "network"].includes(e.kind)
      )
        seqs.add(e.seq);
    }
    findings.set(fingerprint, {
      ...input,
      fingerprint,
      actor: event.actor,
      step: event.step,
      replay: {
        view,
        from: Math.max(0, event.t - 30000, action ? action.t - action.ms : 0),
        to: event.t,
      },
      eventSeqs: [...seqs].sort((a, b) => a - b),
      shots: event.shot ? [event.shot] : [],
    });
  }
  return [...findings.values()];
}
