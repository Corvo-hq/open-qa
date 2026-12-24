import type { Exploration, summarizeAcceptance } from "@corvo/qa-engine/protocol";
import type { RunProjection } from "@corvo/qa-inspect";
import type { PlayerClock, ReplayAction } from "@corvo/qa-replay";
import type { RunMarker } from "./run-markers";
export type RunDetail = {
  id: string;
  title: string;
  exploration?: {
    stop: Exploration["stop"];
    findings: Array<{
      seq: number;
      title: string;
      category: string;
      severity: string;
      reproductionSteps: string[];
      expected: string;
      description: string;
      view: string;
      replay: { from: number; to: number };
      hasShot?: boolean;
      shotMasked?: boolean;
    }>;
  };
  acceptance?: ReturnType<typeof summarizeAcceptance>;
  testCase?: {
    name: string;
    story: string;
    revision: string;
    prerequisites: string[];
    actors: string[];
  } | null;
  findings?: { index: number; description: string }[];
  startedAt: number;
  timeZone: string;
  status: RunProjection["status"];
  reason: string | null;
  classification?: {
    category: string | null;
    status: string;
    taxonomy?: { project: string; version: string };
    reason: string;
  };
  /**
   * What the player counts: `duration`, `initialTime`, `recordings[].interval` and `missing` are on
   * this clock. Steps, actions and events are always in run time, so on the recordings' own clock
   * they must not seek or label the player.
   */
  clock: PlayerClock;
  duration: number | null;
  target: string | null;
  runDuration: number | null;
  initialTime: number;
  inactivity?: { start: number; end: number }[];
  /** Browser actions of every recorded view, with redacted labels. */
  actions?: ReplayAction[];
  /** What the agent said it was doing, in run order. */
  narration?: { t: number; text: string; actor?: string; step?: string }[];
  /** Failed checks and reviews, console errors, HTTP errors and page errors. */
  markers?: RunMarker[];
  steps: {
    id: string;
    name: string;
    actor: string;
    instruction?: string | null;
    checks?: string[];
    actions?: { t: number; label: string; view?: string }[];
    seek: number;
    end: number | null;
    failure: number | null;
    failureView: string | null;
    judgeFailed?: boolean;
    status: RunProjection["steps"][number]["status"];
    reason: string | null;
  }[];
  runtime: string | null;
  modelAccess: RunProjection["modelAccess"];
  heals: (Omit<RunProjection["heals"][number], "beforeShot" | "shot"> & {
    before: boolean;
    after: boolean;
  })[];
  usage: RunProjection["usage"];
  usageBreakdown?: RunProjection["usageBreakdown"];
  events: { seq: number; t: number; kind: string; step?: string; actor?: string; text?: string }[];
  nextEvent: number | null;
  recordings: (RunDetail["recording"] & {
    actor: string | null;
    type: string;
    interval?: { openedAt: number; closedAt: number | null };
    /** Run time ranges the recording does not cover, with the reason. */
    missing?: { start: number; end: number; reason: string; label: string }[];
  })[];
  recording: {
    state: "available" | "missing" | "unavailable";
    view: string | null;
    label: string;
    warning: string | null;
  };
};
