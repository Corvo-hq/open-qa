import type { Diagnostics } from "./diagnostics-types";
import type { Catalog, Configuration } from "./catalog-types";
import type { RunsQuery } from "./runs-query";
import type { RunsResult } from "./runs-types";

export type ReadContext = Readonly<{ principal: "local-owner"; projectId: string }>;
export type ShellOverview = {
  projectId: string;
  hasRuns: boolean;
  settings: readonly { id: string; label: string }[];
};
export type ReadResult<T> = {
  schemaVersion: 1;
  source: "local";
  capturedAt: string;
  completeness: "complete" | "partial";
} & ({ kind: "success"; data: T } | { kind: "error"; code: "unavailable" });
/** Capabilities grow with delivered readers; callers cannot infer support from route names. */
export interface StudioReadPort {
  detail(context: ReadContext, runId: string): Promise<ReadResult<import("./run-types").RunDetail>>;
  diagnostics(context: ReadContext): Promise<ReadResult<Diagnostics>>;
  overview(context: ReadContext): Promise<ReadResult<ShellOverview>>;
  runs(context: ReadContext, query: RunsQuery): Promise<RunsResult>;
  catalog(context: ReadContext): Promise<ReadResult<Catalog>>;
  configuration(context: ReadContext): Promise<ReadResult<Configuration>>;
}
