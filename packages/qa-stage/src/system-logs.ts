import { z } from "zod";
import type { SurfaceAdapter } from "./surface-adapter";
import {
  checked,
  conditionContext,
  invalidSystemExpectation,
  readJson,
  requestSignal,
  systemOutput,
  fullEvidence,
  type Fetcher,
} from "./system-common";

const input = z.strictObject({ filter: z.string().min(1).max(16000) });
export function logsSurface(
  config: { project: string; accessToken: string },
  fetcher: Fetcher = fetch
): SurfaceAdapter {
  const read = async (filter: string, signal?: AbortSignal) => {
    input.parse({ filter });
    const raw = await readJson(
      await fetcher("https://logging.googleapis.com/v2/entries:list", {
        method: "POST",
        redirect: "error",
        signal: requestSignal(signal),
        headers: {
          authorization: `Bearer ${config.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          resourceNames: [`projects/${config.project}`],
          filter,
          pageSize: 100,
          orderBy: "timestamp desc",
        }),
      })
    );
    const data = z
      .object({
        entries: z.array(z.record(z.string(), z.json())).default([]),
        nextPageToken: z.string().optional(),
      })
      .parse(raw);
    // A filter cannot broaden the resourceNames scope. Also reject unexpected cross-project data.
    if (
      data.entries.some(
        (entry) =>
          typeof entry.logName === "string" &&
          !entry.logName.startsWith(`projects/${config.project}/`)
      )
    )
      throw new Error("Log entry is outside the QA project");
    return fullEvidence(
      { entries: data.entries, total: data.entries.length, hasMore: !!data.nextPageToken },
      [config.accessToken]
    );
  };
  return {
    name: "logs",
    expectPollIntervalMs: 5000,
    tools: [
      {
        name: "logs_query",
        description: "Read Cloud Logging entries in the testapp QA project",
        scope: "actor",
        inputSchema: input,
        execute: async ({ filter }, context) =>
          systemOutput(await read(String(filter), context.signal)),
      },
    ],
    expect: async (request, context) => {
      const parsed = z
        .strictObject({
          ...conditionContext,
          type: z.enum(["logs.entry", "logs.contains"]),
          filter: input.shape.filter,
          contains: z.string().optional(),
        })
        .safeParse(request.condition);
      if (!parsed.success) return invalidSystemExpectation();
      const data = await read(parsed.data.filter, context.signal);
      const entries = data.entries as object[];
      return checked(
        entries.some(
          (entry) => !parsed.data.contains || JSON.stringify(entry).includes(parsed.data.contains)
        ),
        data
      );
    },
  };
}
