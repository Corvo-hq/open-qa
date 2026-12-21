import type { CompiledStep } from "@corvo/qa-engine";
import type { Condition, RunEvent } from "@corvo/qa-engine/protocol";
import type { RunProjection } from "@corvo/qa-inspect";
import { SECRET_ASSIGNMENT } from "@corvo/qa-replay";

export const runText = (value: string) =>
  value
    .slice(0, 4000)
    .replace(/https?:\/\/[^\s<>"']+/g, (value) => {
      try {
        const url = new URL(value);
        return `${url.origin}${url.pathname}`;
      } catch {
        return "[URL unavailable]";
      }
    })
    .replace(SECRET_ASSIGNMENT, "$1=[redacted]");

export function describeCheck(condition: Condition) {
  const label = [condition.text, condition.name, condition.role].find((v) => typeof v === "string");
  const subject = typeof label === "string" ? "“" + runText(label) + "”" : "The element";
  switch (condition.type) {
    case "web.visible":
      return subject + " is visible";
    case "web.hidden":
      return subject + " is hidden";
    case "web.url":
      return typeof condition.matches === "string"
        ? "URL matches " + runText(condition.matches)
        : "URL matches the expected location";
    case "http.status":
      return (
        "HTTP response status" +
        (typeof condition.equals === "number" ? " equals " + condition.equals : " matches")
      );
    default:
      return runText(condition.type.replace(/[._-]/g, " "));
  }
}

const tools: Record<string, string> = {
  web_click: "Click",
  screen_click: "Click",
  web_fill: "Entering text",
  web_type: "Typing",
  screen_type: "Typing",
  web_goto: "Opening page",
  web_navigate: "Opening page",
  view_snapshot: "Reading page",
  view_screenshot: "Inspecting screen",
  view_list: "Listing views",
  step_done: "Finishing step",
  web_wait_for: "Waiting for page",
  web_snapshot: "Reading page",
};
function cue(event: RunEvent) {
  switch (event.kind) {
    case "step_phase":
      return {
        agent: "Agent is working",
        healing: "Repairing the step",
        checking: "Checking assertions",
        replaying: "Replaying actions",
      }[event.phase];
    case "step_started":
      return "Starting step";
    case "action": {
      const label = tools[event.tool] ?? runText(event.tool.replace(/[._-]/g, " "));
      const target =
        event.target?.layer === "semantic" && (event.target.name || event.target.label);
      return label + (target && label === "Click" ? " “" + runText(target) + "”" : "");
    }
    case "expect_result":
      return (
        (event.result.passed ? "Verified: " : "Check failed: ") + describeCheck(event.condition)
      );
    case "judge_result":
      return "Review " + event.result.verdict + ": " + runText(event.condition);
    case "step_finished":
      return "Step " + event.status;
  }
}

export function projectSteps(
  projection: Pick<RunProjection, "events" | "steps">,
  definitions: CompiledStep[] = []
) {
  const specs = new Map(definitions.map((step) => [step.id, step]));
  const evidence = new Map(
    projection.steps.map((step) => [
      step.id,
      {
        start: step.seek,
        checks: new Set<string>(),
        actions: [] as { t: number; label: string; view?: string }[],
      },
    ])
  );
  const judgeFailures = new Set<string>();
  for (const e of projection.events) {
    const row = e.step && evidence.get(e.step);
    if (!row) continue;
    if (
      e.kind === "judge_result" &&
      e.result.verdict === "failed" &&
      e.result.evidence.source !== "deterministic"
    )
      judgeFailures.add(JSON.stringify([e.actor, e.step]));
    if (e.kind === "expect_result") row.checks.add(describeCheck(e.condition));
    if (e.kind === "judge_result") row.checks.add(runText(e.condition));
    const label = cue(e);
    if (label)
      row.actions.push({
        t: Math.max(row.start, e.kind === "action" ? e.t - e.ms : e.t),
        label,
        ...(e.view && { view: e.view }),
      });
  }
  return projection.steps.map((step) => {
    const spec = specs.get(step.id),
      row = evidence.get(step.id)!;
    const instruction =
      spec?.do ??
      (spec?.run ? "Run " + spec.run : undefined) ??
      (spec?.waitFor
        ? "Wait for " +
          (typeof spec.waitFor === "string" ? spec.waitFor : describeCheck(spec.waitFor))
        : null);
    const name =
      /^step-\d+[_]*$/.test(step.id) && instruction ? instruction.split(/[，,；;。]/)[0] : step.id;
    const checks = new Set([
      ...(spec?.expect.map(describeCheck) ?? []),
      ...(spec?.judge ? [runText(spec.judge)] : []),
      ...row.checks,
    ]);
    return {
      id: step.id,
      seek: step.seek,
      end: step.end,
      status: step.status,
      judgeFailed: judgeFailures.has(JSON.stringify([step.actor, step.id])),
      failure: step.failure,
      name: runText(name),
      actor: runText(step.actor),
      instruction: instruction && runText(instruction),
      checks: [...checks],
      actions: row.actions.sort((a, b) => a.t - b.t),
      reason: step.reason ? runText(step.reason) : null,
      failureView: step.failureView ? runText(step.failureView) : null,
    };
  });
}
