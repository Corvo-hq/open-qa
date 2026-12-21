import { QA_STATUS } from "./vocabulary";
import { type Exploration, runPhaseSchema, verdictSchema } from "@corvo/qa-engine/protocol";

const phases = {
  queued: "queued",
  provisioning: "preparing",
  leasing: "preparing",
  setup: "preparing",
  running: "running",
  judging: "checking",
  cleanup: "cleaning-up",
  finished: "result-unavailable",
} as const;

export function projectStatus(input: {
  exploration?: Exploration["stop"];
  verdict?: string;
  eventVerdict?: string;
  eventVerdicts?: readonly string[];
  phase?: string;
  live?: boolean;
  contradictory?: boolean;
}) {
  const sources = {
    ...(input.exploration && { exploration: input.exploration }),
    verdict: input.verdict ?? null,
    eventVerdict: input.eventVerdict ?? null,
    phase: input.phase ?? null,
    eventVerdicts: [...(input.eventVerdicts ?? [])],
  };
  const verdicts = [input.verdict, input.eventVerdict, ...(input.eventVerdicts ?? [])].filter(
    (value) => value !== undefined
  );
  let status: keyof typeof QA_STATUS;
  if (input.contradictory || new Set(verdicts).size > 1) status = "inconsistent";
  else if (verdicts.length) {
    const verdict = verdictSchema.safeParse(verdicts[0]);
    status = verdict.success ? verdict.data : "unknown";
  } else if (input.exploration)
    status =
      input.exploration === "error" || input.exploration === "canceled"
        ? input.exploration
        : "explored";
  else if (input.phase === "finished") status = "result-unavailable";
  else if (input.phase !== undefined && !runPhaseSchema.safeParse(input.phase).success)
    status = "unknown";
  else if (input.live === true && input.phase) status = phases[input.phase as keyof typeof phases];
  else status = "incomplete";
  return { status, ...QA_STATUS[status], sources };
}
