import type { Diagnostics } from "./diagnostics-types";
import {
  type DoctorSummary,
  doctorSummarySchema,
  environmentPresence,
} from "@corvo/qa-inspect/diagnostics";
import { readProject, readSafeFile } from "./files.mjs";
import type { ReadContext, ReadResult } from "./port";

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
    let state: Diagnostics["state"] = "available";
    let summary: DoctorSummary | null = null;
    try {
      const value: unknown = JSON.parse(await readSafeFile(this.qaRoot, "doctor-summary.json"));
      const result = doctorSummarySchema.safeParse(value);
      if (result.success && result.data.projectId === this.projectId) summary = result.data;
      else
        state =
          value &&
          typeof value === "object" &&
          "schemaVersion" in value &&
          value.schemaVersion !== 1
            ? "unsupported"
            : "unavailable";
    } catch (error) {
      state =
        error instanceof Error && "code" in error && error.code === "ENOENT"
          ? "missing"
          : "unavailable";
    }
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
