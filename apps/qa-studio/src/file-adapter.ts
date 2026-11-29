import { opendir } from "node:fs/promises";
import { assertDirectory, readProject } from "./files.mjs";
import type { ReadContext, ReadResult, ShellOverview, StudioReadPort } from "./port";
import { validId } from "./urls";
import { readRuns } from "./runs-reader";
import type { RunsQuery } from "./runs-query";
import type { RunsResult } from "./runs-types";

export class FileStudioAdapter implements Pick<StudioReadPort, "overview" | "runs"> {
  constructor(
    private readonly qaRoot: string,
    private readonly projectId: string
  ) {}
  async runs(context: ReadContext, query: RunsQuery): Promise<RunsResult> {
    if (context.principal !== "local-owner" || context.projectId !== this.projectId)
      throw new Error("Project is not accessible");
    const metadata = {
      schemaVersion: 1,
      source: "local",
      capturedAt: new Date().toISOString(),
    } as const;
    let stage = "project";
    try {
      const project = await readProject(this.qaRoot, false);
      if (project.projectId !== context.projectId) throw new Error("Project changed");
      stage = "runs";
      const data = await readRuns(this.qaRoot, query, project.timeZone, project.timeZoneFallback);
      return {
        ...metadata,
        kind: "success",
        completeness: data.skipped ? "partial" : "complete",
        data,
      };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      const reason =
        typeof code === "string" &&
        ["ENOENT", "EACCES", "EPERM", "EIO", "EMFILE", "ENFILE"].includes(code)
          ? code
          : error instanceof Error && error.name === "YAMLParseError"
            ? "invalid-config"
            : error instanceof Error && error.message === "Run scan limit reached"
              ? "scan-limit"
              : "unavailable";
      console.error(`[qa-studio] Runs read failed: ${stage} (${reason})`);
      return { ...metadata, completeness: "partial", kind: "error", code: "unavailable" };
    }
  }
  async overview(context: ReadContext): Promise<ReadResult<ShellOverview>> {
    if (context.principal !== "local-owner" || context.projectId !== this.projectId)
      throw new Error("Project is not accessible");
    const metadata = {
      schemaVersion: 1,
      source: "local",
      capturedAt: new Date().toISOString(),
      completeness: "complete",
    } as const;
    try {
      const project = await readProject(this.qaRoot, false);
      if (project.projectId !== context.projectId) throw new Error("Project changed");
      let hasRuns = false;
      try {
        const runs = await assertDirectory(this.qaRoot, "runs");
        let scanned = 0;
        for await (const entry of await opendir(runs)) {
          if (++scanned > 1000) throw new Error("Run scan limit reached");
          if (entry.isDirectory() && validId(entry.name)) {
            hasRuns = true;
            break;
          }
          if (entry.isSymbolicLink()) throw new Error("Linked run is not accessible");
        }
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      return {
        ...metadata,
        kind: "success",
        data: { projectId: this.projectId, hasRuns, settings: [] },
      };
    } catch {
      return { ...metadata, completeness: "partial", kind: "error", code: "unavailable" };
    }
  }
}
