import { createHash } from "node:crypto";
import { stringify } from "yaml";
import {
  compile,
  expectSchema,
  flowSchema,
  SecretRedactor,
  type ExpectSpec,
} from "@corvo/qa-engine";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import type { FileRunReader } from "./reader";

type Run = Awaited<ReturnType<FileRunReader["readRun"]>>;
export type FindingSelection = { finding: number } | { step: string; actor?: string };
export type DraftFormat = "issue" | "flow" | "pr";
export class DraftUnavailable extends Error {}
export const screenshotWarning =
  "Screenshot pixels may contain unmasked secrets. Review each image before sharing.";
// Keep untrusted Markdown (including remote images) literal in exported evidence.
const literal = (s: string) =>
  s.replace(/[@#]/g, "$&\u200b").replace(/[\\`*_{}[\]()<>#!|~@]/g, "\\$&");

function sharedUrl(value: string, clean: (text: string) => string) {
  if (!URL.canParse(value)) throw new Error("Invalid artifact or issue URL");
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    clean(url.href) !== url.href ||
    /[()<>]/.test(url.href)
  )
    throw new Error("Invalid artifact or issue URL");
  return url.href;
}

function summarize(labels: string[]) {
  const counts = new Map<string, number>();
  for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
  return (
    Array.from(counts, ([label, count]) => (count > 1 ? label + " × " + count : label)).join(
      ", "
    ) || "none"
  );
}

function actionText(event: RunEvent, baseUrl: string, format: DraftFormat) {
  if (event.kind !== "action" || !event.ok) return;
  const target = event.target?.layer === "semantic" && (event.target.name || event.target.label);
  if (event.tool === "web_goto" && typeof event.args.url === "string") {
    try {
      const url = new URL(event.args.url, baseUrl);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.search ||
        url.username ||
        url.password ||
        (url.hash && !/^#\/[\w/-]*$/.test(url.hash))
      ) {
        if (format === "flow")
          throw new DraftUnavailable(
            "Navigation contains private URL parameters. Supply reviewed --reproduce instructions"
          );
        return "Navigate to the page (private URL parameters omitted)";
      }
      const location =
        url.origin === new URL(baseUrl).origin ? url.pathname : url.origin + url.pathname;
      return "Navigate to " + location + (url.hash ? " using route " + url.hash : "");
    } catch (error) {
      if (error instanceof DraftUnavailable) throw error;
      return;
    }
  }
  if (
    !/^(?:web|screen)_(?:click|double_click|fill|press|select|scroll|back|reload|drag|type|key)$/.test(
      event.tool
    )
  )
    return;
  const detail =
    event.tool === "web_press" && typeof event.args.key === "string"
      ? event.args.key
      : event.tool === "web_select" && Array.isArray(event.args.values)
        ? event.args.values.filter((v) => typeof v === "string").join(", ")
        : "";
  return (
    event.tool.split("_").slice(1).join(" ") +
    (target ? " " + target : "") +
    (detail ? " " + detail : "")
  );
}

function evidenceRedactor(events: readonly RunEvent[], known?: SecretRedactor) {
  const redactor = new SecretRedactor();
  const sensitiveValues = new Set(known?.values());
  // Older artifacts can echo form input in a later label or failure reason.
  // Register input once so encoded copies receive the same masking as the run log.
  for (const event of events) {
    if (event.kind !== "action") continue;
    for (const [key, value] of Object.entries(event.args)) {
      if (
        typeof value === "string" &&
        (SecretRedactor.sensitiveField(key) ||
          (["web_fill", "screen_type"].includes(event.tool) &&
            ["value", "text"].includes(key) &&
            event.target?.layer === "semantic" &&
            SecretRedactor.sensitiveField([event.target.name, event.target.label].join(" "))))
      )
        sensitiveValues.add(value);
    }
  }
  redactor.add(sensitiveValues);
  return redactor;
}

function recordedAssertions(
  events: RunEvent[],
  refs: Set<number> | undefined,
  clean: (s: string) => string
) {
  const checks: ExpectSpec[] = [];
  const judges: string[] = [];
  let unsupported = false;
  const views = new Set<string>();
  const latest = new Map<string, Extract<RunEvent, { kind: "expect_result" }>>();
  const selected = new Set<string>();
  for (const event of events) {
    if (event.kind === "expect_result") {
      const key = JSON.stringify([event.actor, event.step, event.view, event.condition]);
      latest.set(key, event);
      if (!refs || refs.has(event.seq)) selected.add(key);
    }
    if (
      (!refs || refs.has(event.seq)) &&
      event.kind === "judge_result" &&
      event.result.verdict === "failed" &&
      event.result.evidence.source !== "deterministic"
    ) {
      if (event.view) views.add(event.view);
      judges.push(clean(event.condition));
    }
  }
  for (const key of selected) {
    const event = latest.get(key)!;
    if (event.result.passed) continue;
    const view = event.view ?? event.condition.view;
    if (typeof view === "string") views.add(view);
    const { type, ...params } = event.condition;
    if (
      ![
        "web.visible",
        "web.url",
        "web.images_loaded",
        "web.no_console_errors",
        "web.network",
        "web.a11y",
        "web.trace",
      ].includes(type)
    ) {
      unsupported = true;
      continue;
    }
    const parsed = expectSchema.safeParse({ [type]: { ...params, view: "web" } });
    if (!parsed.success) {
      unsupported = true;
      continue;
    }
    // Masking an equality or URL predicate could turn a failing test green.
    // Reuse the check only if every operand survives export unchanged.
    let portable = true;
    JSON.stringify(parsed.data, (_key, value: unknown) => {
      if (
        typeof value === "string" &&
        (clean(value) !== value || /\[redacted\]|\*\*\*|\[URL omitted\]/i.test(value))
      )
        portable = false;
      return value;
    });
    if (portable) checks.push(parsed.data);
    else unsupported = true;
  }
  return { checks, judges, unsupported, views };
}

export function findingDraft(
  run: Run,
  selector: FindingSelection,
  format: DraftFormat,
  options: {
    screenshots?: boolean;
    artifactBase?: string;
    reproduce?: string[];
    issueUrl?: string;
    expected?: string;
    redactor?: SecretRedactor;
  } = {}
) {
  if (run.secretScanFailed) throw new Error("Draft export blocked by the run secret scan");
  const redactor = evidenceRedactor(run.projection.events, options.redactor);
  const clean = (s: string) => redactor.shareableText(s);
  const finding = "finding" in selector ? run.findings[selector.finding - 1] : undefined;
  if ("finding" in selector && !finding) throw new Error("Finding does not exist");
  const id = finding?.step ?? ("step" in selector ? selector.step : "");
  const actor = finding?.actor ?? ("actor" in selector ? selector.actor : undefined);
  const matches = run.projection.steps.filter((s) => s.id === id && (!actor || s.actor === actor));
  if (matches.length > 1) throw new Error("Select a unique step and actor");
  const step = matches[0];

  const refs = new Set(finding?.eventSeqs);
  const events = run.projection.events.filter(
    (e) => refs.has(e.seq) || (e.step === id && (!e.actor || e.actor === (actor ?? step?.actor)))
  );
  const eventIds = new Set(events.map((e) => e.seq));
  const views = new Set(events.map((e) => e.view).filter(Boolean));
  const diagnostics = run.projection.events.filter(
    (e) =>
      eventIds.has(e.seq) ||
      (!e.step && step && e.t >= step.start && e.t <= (step.end ?? step.start) && views.has(e.view))
  );
  const {
    checks,
    judges,
    unsupported,
    views: assertionViews,
  } = recordedAssertions(events, finding ? refs : undefined, clean);
  if (!finding && (!step || (step.status !== "failed" && !judges.length)))
    throw new Error("Select a failed step");
  const expected = options.expected || finding?.expected;
  if (expected) {
    if (options.expected) checks.length = 0;
    judges.splice(0, judges.length, clean(expected));
  }
  if (finding && !judges.length && !checks.length)
    judges.push(
      "Verify that the following reported defect is absent: " + clean(finding.description)
    );
  const end = step?.end ?? events.at(-1)?.t ?? 0;
  const lane = actor ?? step?.actor;
  const history = run.projection.events.filter(
    (e) => e.t <= end && (e.actor === lane || (!e.actor && eventIds.has(e.seq)))
  );
  const targetView =
    assertionViews.values().next().value ??
    step?.failureView ??
    events.findLast((e) => e.kind === "action")?.view;
  const opened = history.find(
    (e) => e.kind === "view_opened" && e.type === "page" && (!targetView || e.view === targetView)
  );
  const start = opened?.kind === "view_opened" ? clean(new URL(opened.url).pathname) : "/";
  const instructions = options.reproduce ?? finding?.reproductionSteps;
  const groups: { step?: string; actions: string[] }[] = [];
  if (instructions) groups.push({ step: id, actions: instructions.map(clean) });
  else
    for (const event of history) {
      if (targetView && event.view && event.view !== targetView) continue;
      const action = actionText(
        event,
        opened?.kind === "view_opened" ? opened.url : "https://example.invalid",
        format
      );
      if (!action) continue;
      let group = groups.at(-1);
      if (!group || group.step !== event.step) {
        group = { step: event.step, actions: [] };
        groups.push(group);
      }
      group.actions.push(clean(action));
    }
  if (groups.at(-1)?.step !== id && (opened || groups.length))
    groups.push({ step: id, actions: ["Observe the page"] });
  const steps = groups.flatMap((g) => g.actions);
  const failedJudge = events.find(
    (e) =>
      e.kind === "judge_result" &&
      e.result.verdict === "failed" &&
      e.result.evidence.source !== "deterministic"
  );
  const actual = clean(
    finding?.description ??
      step?.reason ??
      (failedJudge?.kind === "judge_result" ? failedJudge.result.reason : "Step failed")
  );
  const ref =
    "finding" in selector
      ? `finding:${run.run.id}:${selector.finding}`
      : `${run.run.id}/${lane}/${id}`;
  const issue = options.issueUrl ? sharedUrl(options.issueUrl, clean) : undefined;
  const title = (actual || "QA finding").slice(0, 160);
  if (format === "flow") {
    if (unsupported && !options.expected)
      throw new DraftUnavailable(
        "A failed check cannot be exported. Supply the expected result with --expected"
      );
    if (assertionViews.size > 1)
      throw new DraftUnavailable("Regression involves multiple views. Author a multi-view flow");
    if (!steps.length)
      throw new DraftUnavailable(
        "No reproduction actions were recorded. Supply --reproduce <instruction>"
      );
    if (!checks.length && !judges.length)
      throw new DraftUnavailable("Supply the expected result to draft a regression flow");
    const flow = {
      key: "regression." + createHash("sha256").update(ref).digest("hex").slice(0, 16),
      name: title,
      story: "Regression for " + clean(ref) + ". " + actual + (issue ? "\nIssue: " + issue : ""),
      status: "draft",
      tier: "T4",
      prod: "never",
      actors: { tester: { views: ["web"] } },
      views: { web: { surface: "web", start: start.startsWith("//") ? "/" : start } },
      steps: groups.map((group, i) => ({
        actor: "tester",
        do: group.actions.join("\n"),
        ...(i === groups.length - 1 && {
          ...(checks.length && { expect: checks }),
          ...(judges.length && { judge: judges.join(". ") }),
        }),
      })),
    };
    if (JSON.stringify(flow).includes("{{"))
      throw new DraftUnavailable("Review template references before drafting this flow");
    compile(flowSchema.parse(flow));
    return { title, markdownTitle: literal(title), body: stringify(flow) };
  }
  const prefix = options.artifactBase
    ? sharedUrl(options.artifactBase, clean).replace(/\/?$/, "/")
    : "";
  const linkable = clean(run.run.id) === run.run.id;
  const replay = `${prefix}runs/${run.run.id}/report.html`;
  const shots = new Set([
    ...(finding?.shots ?? []),
    ...events.flatMap((e) => (e.kind === "action" && e.shot ? [e.shot] : [])),
  ]);
  const lines = [
    ...(format === "pr"
      ? [
          "## Proposed fix",
          "Describe the change that resolves this finding.",
          "",
          "## Regression verification",
          "- [ ] Reproduce on the affected revision.",
          "- [ ] Pass the same flow on the fixed revision.",
          "",
        ]
      : []),
    "## Reproduction",
    ...(steps.length
      ? steps.map((s, i) => `${i + 1}. ${literal(s)}`)
      : ["No reproduction actions were recorded."]),
    "",
    "## Expected",
    ...[...judges, ...checks.map((c) => JSON.stringify(c))].map(literal),
    ...(!checks.length && !judges.length ? ["Expected result was not recorded."] : []),
    "",
    "## Actual",
    literal(actual),
    ...(unsupported ? ["A recorded failure requires a manually authored assertion."] : []),
    "",
    "## Evidence",
    "Source: " + literal(clean(ref)),
    ...(issue ? [`[Related issue](${issue})`] : []),
    linkable
      ? prefix
        ? `[Run report and replay](${replay})`
        : `Local report: \`${replay}\``
      : "Run link redacted.",
    "Events: " +
      (events
        .slice(0, 128)
        .map((e) => e.seq)
        .join(", ") || "none"),
    "Console: " +
      summarize(
        diagnostics.flatMap((e) =>
          e.kind === "console" ? [e.level] : e.kind === "page_error" ? ["page error"] : []
        )
      ),
    "Network: " +
      summarize(
        diagnostics.flatMap((e) =>
          e.kind === "network" ? [String(e.status ?? "no response")] : []
        )
      ),
    "",
    screenshotWarning,
  ];
  if (options.screenshots && linkable)
    for (const shot of shots) {
      if (/^shots\/[\w-]+\.png$/i.test(shot) && clean(shot) === shot)
        lines.push(
          prefix
            ? `[Screenshot](${prefix}runs/${run.run.id}/stage/${shot})`
            : `Local screenshot: \`runs/${run.run.id}/stage/${shot}\``
        );
    }
  return { title, markdownTitle: literal(title), body: lines.join("\n") + "\n" };
}
