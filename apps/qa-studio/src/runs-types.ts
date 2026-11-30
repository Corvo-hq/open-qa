import type { RunProjection, projectStatus } from "@corvo/qa-inspect";
import type { ReadResult } from "./port";
export type RunRow = {
  id: string;
  flow: string;
  startedAt: number;
  timeZone: string;
  status: ReturnType<typeof projectStatus>;
  target: string | null;
  duration: number | null;
  usage: RunProjection["usage"];
  usageBreakdown?: RunProjection["usageBreakdown"];
  modelAccess?: RunProjection["modelAccess"];
  healCount?: number;
  healed?: boolean;
  evidenceUnavailable?: boolean;
};
export type RunsData = {
  since: number | null;
  rows: RunRow[];
  nextCursor: string | null;
  skipped: number;
  flows: string[];
  targets: string[];
  hasMissingTarget?: boolean;
  timeZone: string;
  timeZoneFallback: boolean;
};
export type RunsResult = ReadResult<RunsData>;
