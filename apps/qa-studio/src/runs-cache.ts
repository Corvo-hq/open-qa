import { z } from "zod";
import { formatZoned } from "@/ui/lib/format-time";
import { projectStatus } from "@corvo/qa-inspect";
import { explorationSchema, tokenUsageSchema } from "@corvo/qa-engine/protocol";
import type { RunsData } from "./runs-types";
import { parseRunsQuery, runsSearch } from "./runs-query";

export type Snapshot = { data: RunsData; capturedAt: string; pages: number };
export type Saved = {
  snapshot: Snapshot;
  y: number;
  focus: { id: string; href: string | null; name: string | null };
};
const storageKey = "cv-studio-runs-v2";
const memory = new Map<string, Saved>();
const zone = z.string().refine((value) => {
  try {
    formatZoned(0, { timeZone: value, now: new Date(0) });
    return true;
  } catch {
    return false;
  }
});
const projectedUsage = tokenUsageSchema.extend({
  costUsd: z.number().finite().nonnegative().nullable(),
});
const schema = z.object({
  snapshot: z.object({
    capturedAt: z.iso.datetime(),
    pages: z.number().int().min(1).max(500),
    data: z.object({
      since: z.number().safe().nonnegative().nullable(),
      rows: z
        .array(
          z.object({
            id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
            flow: z.string(),
            startedAt: z.number().safe().nonnegative(),
            timeZone: zone,
            target: z.string().nullable(),
            duration: z.number().nonnegative().nullable(),
            usage: projectedUsage.nullable(),
            usageBreakdown: z
              .array(
                z.object({
                  source: z.enum(["main", "heal", "judge", "reviewer"]).nullable(),
                  billing: z.enum(["subscription", "metered"]).nullable(),
                  usage: projectedUsage,
                })
              )
              .optional(),
            modelAccess: z.enum(["login", "env"]).nullable().optional(),
            // Recompute presentation from the recorded verdict rather than trusting stored CSS/copy.
            status: z
              .object({
                sources: z.object({
                  verdict: z.string().nullable(),
                  exploration: explorationSchema.shape.stop.optional(),
                }),
              })
              .transform((value) =>
                projectStatus({
                  exploration: value.sources.exploration,
                  verdict: value.sources.verdict ?? undefined,
                })
              ),
          })
        )
        .max(10000),
      nextCursor: z.string().max(512).nullable(),
      skipped: z.number().int().nonnegative(),
      flows: z.array(z.string()),
      targets: z.array(z.string()),
      hasMissingTarget: z.boolean().optional(),
      timeZone: zone,
      timeZoneFallback: z.boolean(),
    }),
  }),
  y: z.number().finite().nonnegative(),
  focus: z.object({ id: z.string(), href: z.string().nullable(), name: z.string().nullable() }),
});
export function readSaved(key: string): Saved | undefined {
  if (memory.has(key)) return memory.get(key);
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw || raw.length > 1000000) return;
    const entries = z
      .array(z.tuple([z.string(), schema]))
      .max(10)
      .parse(JSON.parse(raw));
    for (const [key, value] of entries) memory.set(key, value);
    return memory.get(key);
  } catch {
    return;
  }
}
export function writeSaved(key: string, value: Saved) {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > 10) memory.delete(memory.keys().next().value!);
  try {
    const entries = [...memory];
    let raw = JSON.stringify(entries);
    while (raw.length > 1000000 && entries.length) {
      entries.shift();
      raw = JSON.stringify(entries);
    }
    sessionStorage.setItem(storageKey, raw);
  } catch {
    /* Browser storage can be disabled; client navigation still uses memory. */
  }
}

/** Return to the most recently visited list, including its saved position and focus. */
export function lastRunsSearch(projectId: string): string {
  readSaved(`${projectId}?`);
  const key = [...memory.keys()].reverse().find((key) => key.startsWith(`${projectId}?`));
  if (!key) return "";
  try {
    const query = parseRunsQuery(new URLSearchParams(key.slice(projectId.length + 1)));
    return runsSearch({ ...query, cursor: undefined, since: undefined });
  } catch {
    return "";
  }
}
