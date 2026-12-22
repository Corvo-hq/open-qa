import type { ExecutionPlan } from "@corvo/qa-engine";
import type { RunEvent } from "@corvo/qa-engine/protocol";

// eslint-disable-next-line no-control-regex -- Strip terminal control sequences from flow text.
const plain = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
export class TerminalReporter {
  // Lanes run concurrently, so each actor's current step keeps its own start and action count.
  private readonly current = new Map<string, { started: number; actions: number }>();
  private totalActions = 0;
  private reviewCounts = { completed: 0, incomplete: 0, skipped: 0 };
  private readonly unresolved = new Set<string>();
  private readonly lanes: number;
  constructor(
    private readonly plan: ExecutionPlan,
    private readonly output: (line: string) => void
  ) {
    this.lanes = plan.lanes.filter((lane) => lane.kind === "user").length;
  }
  event(event: RunEvent) {
    const actor = event.actor ?? "";
    // With one lane the actor is obvious; with several, each step line names its actor.
    const who = this.lanes > 1 && event.actor ? `${plain(event.actor)} · ` : "";
    if (event.kind === "step_started") {
      this.current.set(actor, { started: event.t, actions: 0 });
      const step = this.plan.lanes
        .flatMap((lane) => lane.steps)
        .find((step) => step.id === event.step);
      this.output(
        `    ${who}step ${plain(event.step)} started${step?.do ? `: ${plain(step.do)}` : ""}`
      );
    } else if (
      event.kind === "action" &&
      (event.by === "agent" || event.by === "program" || event.by === "replay")
    ) {
      const step = this.current.get(actor);
      if (step) step.actions++;
      this.totalActions++;
    } else if (event.kind === "step_finished") {
      const step = this.current.get(actor) ?? { started: event.t, actions: 0 };
      this.output(
        `    ${who}${event.status} · step ${plain(event.step)} · ${step.actions} actions · ${((event.t - step.started) / 1000).toFixed(1)}s${event.reason ? ` · ${plain(event.reason)}` : ""}`
      );
    } else if (event.kind === "expect_result" && !event.result.passed)
      this.output(
        `      expect ${plain(event.condition.type)} failed: ${plain(event.result.reason ?? "Expectation failed")}`
      );
    else if (event.kind === "judge_result") {
      const source = event.result.evidence.source;
      this.output(
        `      ${who}judge ${event.result.verdict} · step ${plain(event.step ?? "unknown")} · confidence ${event.result.confidence ?? "unavailable"} · source ${plain(typeof source === "string" ? source : "unavailable")} · ${plain(event.result.reason ?? "No reason recorded")}`
      );
    } else if (event.kind === "reviewer_result") {
      this.reviewCounts[event.result.status]++;
      this.output(
        `    Reviewer ${event.result.status} · ${event.originalVerdict} → ${event.verdict} · ${event.result.findings.length} findings · ${plain(event.result.reason)}`
      );
      for (const check of event.result.checks) {
        if (check.status === "unknown" && event.result.status === "incomplete")
          this.unresolved.add(plain(`${check.actor}/${check.step}: ${check.item}`));
        if (check.status !== "pass")
          this.output(
            `      ${plain(check.actor)}/${plain(check.step)} · ${check.item}: ${check.status} · ${plain(check.reason)}`
          );
      }
      for (const finding of event.result.findings)
        this.output(
          `      ${finding.severity} · ${finding.category} · ${plain(finding.actor ?? "unknown actor")}/${plain(finding.step ?? "unknown step")}: ${plain(finding.description)}`
        );
    } else if (event.kind === "usage" && event.costUnknown)
      this.output(`    ${who}Cost unknown: gateway pricing or required token rates unavailable`);
    else if (event.kind === "cache_warning")
      this.output(
        `    ${who}cache warning${event.step ? ` · step ${plain(event.step)}` : ""} · ${plain(event.message)}`
      );
    else if (event.kind === "heal_result")
      this.output(
        `    self-heal ${event.outcome} · step ${plain(event.step)} · ${event.mode} · cache ${event.cache}${event.cacheId ? ` · ${event.cacheId}` : ""}`
      );
    else if (event.kind === "deadlock")
      for (const lane of event.lanes)
        this.output(
          `    deadlock · ${plain(lane.actor)} · ${lane.step === undefined ? "finished" : `step ${plain(lane.step)} waits for ${plain(lane.waitsFor.join(", "))}`}`
        );
    else if (event.kind === "run_finished") {
      const { completed, incomplete, skipped } = this.reviewCounts;
      if (completed + incomplete + skipped)
        this.output(
          `    Reviewer summary · ${completed} completed · ${incomplete} incomplete · ${skipped} skipped${this.unresolved.size ? ` · unresolved: ${[...this.unresolved].join(", ")}` : ""}`
        );
      this.output(
        `    ${event.verdict} · ${this.totalActions} actions · ${(event.t / 1000).toFixed(1)}s${event.reason ? ` · ${plain(event.reason)}` : ""}`
      );
      this.totalActions = 0;
      this.reviewCounts = { completed: 0, incomplete: 0, skipped: 0 };
      this.unresolved.clear();
      this.current.clear();
    }
  }
}
