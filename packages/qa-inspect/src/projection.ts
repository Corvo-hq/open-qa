import type { Exploration, RunEvent } from "@corvo/qa-engine/protocol";
import { projectStatus } from "./status";

type Event<K extends RunEvent["kind"]> = Extract<RunEvent, { kind: K }>;
type Step = {
  id: string;
  actor: string;
  start: number;
  end: number | null;
  status: "passed" | "failed" | "running" | "incomplete";
  reason: string | null;
  seek: number;
  failure: number | null;
  failureView: string | null;
  duration: number | null;
  methods: RunEvent["by"][];
  actions: number;
  evidence: Event<"expect_result" | "judge_result">[];
};
export function projectRun(
  events: readonly RunEvent[],
  options: {
    exploration?: Exploration["stop"];
    verdict?: string;
    reason?: string;
    live?: boolean;
  } = {}
) {
  let end: Event<"run_finished"> | undefined;
  let phase: Event<"run_phase"> | undefined;
  let context: Event<"run_phase"> | undefined;
  let marker: Event<"run_phase"> | undefined;
  let deadlock: Event<"deadlock"> | undefined;
  const endings: string[] = [];
  const leases: Event<"lease_acquired">["resources"] = [];
  let hasLeases = false;
  const steps: Step[] = [];
  const webEvidence: Event<"web_evidence">[] = [];
  const heals: (Omit<Event<"heal_result">, "runtime" | "model" | "modelAccess"> & {
    runtime: string | null;
    model: string | null;
    modelAccess: "login" | "env" | null;
  })[] = [];
  let usage: UsageTotal | null = null;
  const groups = new Map<
    string,
    {
      source: Event<"usage">["source"] | null;
      billing: Event<"usage">["billing"] | null;
      usage: UsageTotal;
    }
  >();
  const active = new Map<string, Map<string, { step: Step; methods: Set<RunEvent["by"]> }>>();
  const agent: number[] = [],
    network: number[] = [],
    console: number[] = [];
  let actions = 0;
  for (const event of events) {
    switch (event.kind) {
      case "run_finished":
        end = event;
        endings.push(event.verdict);
        break;
      case "run_phase":
        phase = event;
        if (!context && event.runtime) context = event;
        if (!marker && event.marker) marker = event;
        break;
      case "deadlock":
        deadlock = event;
        break;
      case "lease_acquired":
        hasLeases = true;
        leases.push(...event.resources);
        break;
      case "heal_result":
        heals.push({
          ...event,
          runtime: event.runtime ?? null,
          model: event.model ?? null,
          modelAccess: event.modelAccess ?? null,
        });
        break;
      case "usage":
        usage = addUsage(usage, event);
        {
          const source = event.source ?? null,
            billing = event.billing ?? null;
          const key = `${source}:${billing}`;
          groups.set(key, {
            source,
            billing,
            usage: addUsage(groups.get(key)?.usage ?? null, event),
          });
        }
        break;
      case "action":
        actions++;
        agent.push(event.seq);
        break;
      case "agent_text":
        agent.push(event.seq);
        break;
      case "network":
        network.push(event.seq);
        break;
      case "web_evidence":
        webEvidence.push(event);
        break;
      case "console":
      case "page_error":
      case "page_crash":
        console.push(event.seq);
        break;
    }
    if (event.step === undefined) continue;
    if (event.kind === "step_started") {
      let actors = active.get(event.step);
      if (!actors) active.set(event.step, (actors = new Map()));
      const step: Step = {
        id: event.step,
        actor: event.actor,
        start: event.t,
        end: null,
        status: "incomplete",
        reason: null,
        seek: event.t,
        failure: null,
        failureView: null,
        duration: null,
        methods: [],
        actions: 0,
        evidence: [],
      };
      steps.push(step);
      // Replacing the same actor closes an unfinished attempt without inventing an end.
      actors.set(event.actor, { step, methods: new Set() });
      continue;
    }
    if (
      !["step_finished", "action", "expect_result", "judge_result"].includes(event.kind) ||
      (event.kind === "step_finished" && event.actor === undefined)
    )
      continue;
    const actors = active.get(event.step);
    if (!actors) continue;
    const targets = event.actor === undefined ? actors.values() : [actors.get(event.actor)];
    for (const entry of targets) {
      if (!entry) continue;
      const { step, methods } = entry;
      if (event.kind === "step_finished") {
        step.end = event.t;
        step.status = event.status;
        step.reason = event.reason ?? null;
        step.failure = event.status === "failed" ? event.t : null;
        if (event.status === "failed") {
          const views = new Set(
            step.evidence.flatMap((e) => {
              const failed =
                e.kind === "expect_result" ? !e.result.passed : e.result.verdict === "failed";
              const view = e.view ?? (e.kind === "expect_result" ? e.condition.view : undefined);
              return failed && typeof view === "string" ? [view] : [];
            })
          );
          step.failureView = event.view ?? (views.size === 1 ? [...views][0] : null);
        }
        step.duration = event.t - step.start;
        actors.delete(step.actor);
      } else if (event.kind === "action") {
        step.actions++;
        if (!methods.has(event.by)) step.methods.push(event.by);
        methods.add(event.by);
      } else if (event.kind === "expect_result" || event.kind === "judge_result") {
        step.evidence.push(event);
      }
    }
  }
  const status = projectStatus({
    exploration: options.exploration,
    verdict: options.verdict,
    eventVerdict: end?.verdict,
    eventVerdicts: endings,
    phase: phase?.phase,
    live: options.live,
    contradictory: new Set(endings).size > 1,
  });
  if (
    options.live === true &&
    ["queued", "preparing", "running", "checking", "cleaning-up"].includes(status.status)
  )
    for (const step of steps) if (step.end === null) step.status = "running";
  const firstFailure = steps.find((step) => step.status === "failed");
  return {
    ...(marker && { marker: marker.marker }),
    ...(hasLeases && { leases }),
    verdict:
      options.exploration || status.status === "inconsistent"
        ? null
        : (end?.verdict ?? options.verdict ?? "incomplete"),
    status,
    initialTime:
      status.status === "failed" ? (firstFailure?.failure ?? firstFailure?.start ?? 0) : 0,
    reason: end?.reason ?? options.reason ?? null,
    // What every lane was waiting for when none could continue.
    deadlock: deadlock?.lanes ?? null,
    duration: events.at(-1)?.t ?? null,
    actions,
    runtime: context?.runtime ?? null,
    modelAccess: context?.modelAccess ?? null,
    usage,
    usageBreakdown: [...groups.values()],
    steps,
    webEvidence,
    heals,
    events: [...events],
    agent,
    network,
    console,
  };
}
export type RunProjection = ReturnType<typeof projectRun>;

type UsageTotal = {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUnknown?: true;
};
function addUsage(total: UsageTotal | null, event: Event<"usage">): UsageTotal {
  const result: UsageTotal = {
    inputTokens: (total?.inputTokens ?? 0) + event.inputTokens,
    outputTokens: (total?.outputTokens ?? 0) + event.outputTokens,
    costUsd: total?.costUsd ?? null,
  };
  if (event.costUsd !== undefined) result.costUsd = (result.costUsd ?? 0) + event.costUsd;
  for (const key of ["cacheReadTokens", "cacheWriteTokens"] as const)
    if (total?.[key] !== undefined || event[key] !== undefined)
      result[key] = (total?.[key] ?? 0) + (event[key] ?? 0);
  if (total?.costUnknown || event.costUnknown) result.costUnknown = true;
  return result;
}
