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
export const screenshotWarning =
  "Screenshot pixels may contain unmasked secrets. Review each image before sharing.";
// Run-store strings have already passed the conductor's SecretRedactor. Strip URL
// credentials and common credential assignments again at the text export boundary.
function display(value: string, redactor: SecretRedactor) {
  return redactor
    .text(value)
    .replace(/https?:\/\/[^\s<>"']+/gi, (match) => {
      try {
        const url = new URL(match);
        return url.origin + url.pathname;
      } catch {
        return "[URL omitted]";
      }
    })
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[redacted]"
    )
    .replace(
      /\b(?:sk-[a-z\d_-]{10,}|gh[pousr]_[a-z\d_]+|github_pat_[a-z\d_]+|xox[baprs]-[a-z\d-]+|(?:AKIA|ASIA)[A-Z\d]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)/gi,
      "[redacted]"
    )
    .replace(/\b(?:bearer|basic)\s+[\w.+=/-]+/gi, "[redacted]")
    .replace(
      /\b(?:authorization|cookie|set-cookie|password|api[_-]?key|(?:access[_-]?)?token|secret)["']?\s*[:=].*$/gim,
      "[redacted]"
    )
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .trim();
}

// Keep untrusted Markdown (including remote images) literal in exported evidence.
const literal = (s: string) => s.replace(/[\\`*_{}[\]()<>#!|~@]/g, "\\$&");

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

function actionText(event: RunEvent) {
  if (event.kind !== "action") return;
  const target = event.target?.layer === "semantic" && (event.target.name || event.target.label);
  if (event.tool === "web_goto" && typeof event.args.url === "string") {
    try {
      return "Navigate to " + new URL(event.args.url, "https://example.invalid").pathname;
    } catch {
      return;
    }
  }
  if (
    !/^(?:web|screen)_(?:click|double_click|fill|press|select|scroll|back|reload|drag|type|key)$/.test(
      event.tool
    )
  )
    return;
  return event.tool.split("_").slice(1).join(" ") + (target ? " " + target : "");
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
        (/password|secret|token|api[_-]?key|cookie|authorization/i.test(key) ||
          (["web_fill", "screen_type"].includes(event.tool) && ["value", "text"].includes(key)))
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
  for (const event of events) {
    if (refs && !refs.has(event.seq)) continue;
    if (event.kind === "judge_result" && event.result.verdict === "failed")
      judges.push(clean(event.condition));
    if (event.kind !== "expect_result" || event.result.passed) continue;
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
    )
      continue;
    const parsed = expectSchema.safeParse({ [type]: { ...params, view: "web" } });
    if (!parsed.success) continue;
    // Masking an equality or URL predicate could turn a failing test green.
    // Reuse the check only if every operand survives export unchanged.
    let portable = true;
    JSON.stringify(parsed.data, (_key, value: unknown) => {
      if (typeof value === "string" && (clean(value) !== value || value.includes("[redacted]")))
        portable = false;
      return value;
    });
    if (portable) checks.push(parsed.data);
  }
  return { checks, judges };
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
  const clean = (s: string) => display(s, redactor);
  const finding = "finding" in selector ? run.findings[selector.finding - 1] : undefined;
  if ("finding" in selector && !finding) throw new Error("Finding does not exist");
  const id = finding?.step ?? ("step" in selector ? selector.step : "");
  const actor = finding?.actor ?? ("actor" in selector ? selector.actor : undefined);
  const matches = run.projection.steps.filter((s) => s.id === id && (!actor || s.actor === actor));
  if (matches.length > 1) throw new Error("Select a unique step and actor");
  const step = matches[0];
  if (!finding && step?.status !== "failed") throw new Error("Select a failed step");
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
  const { checks, judges } = recordedAssertions(events, finding ? refs : undefined, clean);
  const expected = options.expected || finding?.expected;
  if (expected) {
    checks.length = 0;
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
  const opened = history.find((e) => e.kind === "view_opened" && e.type === "page");
  const start = opened?.kind === "view_opened" ? clean(new URL(opened.url).pathname) : "/";
  const steps = (
    options.reproduce ??
    finding?.reproductionSteps ??
    history.map(actionText).filter((v): v is string => !!v)
  ).map(clean);
  if (!steps.length && opened) steps.push("Open the starting page");
  const actual = clean(finding?.description ?? step?.reason ?? "Step failed");
  const ref =
    "finding" in selector
      ? `finding:${run.run.id}:${selector.finding}`
      : `${run.run.id}/${lane}/${id}`;
  const issue = options.issueUrl ? sharedUrl(options.issueUrl, clean) : undefined;
  const title = clean(actual || "QA finding").slice(0, 160);
  if (format === "flow") {
    if (!steps.length)
      throw new Error("No reproduction actions were recorded. Supply --reproduce <instruction>");
    if (!checks.length && !judges.length)
      throw new Error("Supply the expected result to draft a regression flow");
    const flow = {
      key: "regression." + createHash("sha256").update(ref).digest("hex").slice(0, 16),
      name: title,
      story: "Regression for " + clean(ref) + ". " + actual + (issue ? "\nIssue: " + issue : ""),
      status: "draft",
      tier: "T4",
      prod: "never",
      actors: { tester: { views: ["web"] } },
      views: { web: { surface: "web", start: start.startsWith("//") ? "/" : start } },
      steps: steps.map((instruction, i) => ({
        do: instruction,
        ...(i === steps.length - 1 && {
          ...(checks.length && { expect: checks }),
          ...(judges.length && { judge: judges.join(". ") }),
        }),
      })),
    };
    if (JSON.stringify(flow).includes("{{"))
      throw new Error("Review template references before drafting this flow");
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
    "",
    "## Evidence",
    "Source: " + literal(clean(ref)),
    ...(issue ? [`[Related issue](${issue})`] : []),
    linkable ? `[Run report and replay](${replay})` : "Run link redacted.",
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
        lines.push(`[Screenshot](${prefix}runs/${run.run.id}/stage/${shot})`);
    }
  return { title, markdownTitle: literal(title), body: lines.join("\n") + "\n" };
}
