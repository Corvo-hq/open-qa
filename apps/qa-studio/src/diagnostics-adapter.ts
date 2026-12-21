import type { Diagnostics } from "./diagnostics-types";
import { doctorSummarySchema, environmentPresence } from "@corvo/qa-inspect/diagnostics";
import { readProject, readSafeFile } from "./files.mjs";
import type { ReadContext, ReadResult } from "./port";

/** The summary that `open-qa doctor --save` wrote for this project. */
export async function readDoctorSummary(
  qaRoot: string,
  projectId: string
): Promise<Pick<Diagnostics, "state" | "summary">> {
  try {
    const value: unknown = JSON.parse(await readSafeFile(qaRoot, "doctor-summary.json"));
    const result = doctorSummarySchema.safeParse(value);
    if (result.success && result.data.projectId === projectId)
      return { state: "available", summary: result.data };
    const newer =
      value && typeof value === "object" && "schemaVersion" in value && value.schemaVersion !== 1;
    return { state: newer ? "unsupported" : "unavailable", summary: null };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { state: missing ? "missing" : "unavailable", summary: null };
  }
}

export class DiagnosticsAdapter {
  constructor(
    private readonly qaRoot: string,
    private readonly projectId: string
  ) {}
  async diagnostics(context: ReadContext): Promise<ReadResult<Diagnostics>> {
    if (context.principal !== "local-owner" || context.projectId !== this.projectId)
      throw new Error("Project is not accessible");
    const metadata = {
      schemaVersion: 1,
      source: "local",
      capturedAt: new Date().toISOString(),
      completeness: "complete",
    } as const;
    try {
      if ((await readProject(this.qaRoot, false)).projectId !== context.projectId)
        throw new Error("Project changed");
    } catch {
      return { ...metadata, completeness: "partial", kind: "error", code: "unavailable" };
    }
    const { state, summary } = await readDoctorSummary(this.qaRoot, this.projectId);
    return {
      ...metadata,
      completeness: state === "unavailable" || state === "unsupported" ? "partial" : "complete",
      kind: "success",
      data: {
        qaRoot: this.qaRoot,
        state,
        summary,
        presence: summary
          ? environmentPresence().map(
              (item) => summary.presence.find((entry) => entry.key === item.key) ?? item
            )
          : environmentPresence(),
      },
    };
  }
}
