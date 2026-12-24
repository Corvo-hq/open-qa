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

type Action = Extract<RunEvent, { kind: "action" }>;
function targetName(event: Action) {
  const target = event.target;
  return target?.layer === "semantic" ? [target.name, target.label].join(" ").trim() : "";
}
function sensitiveTarget(event: Action) {
  const name = targetName(event);
  return !name || SecretRedactor.sensitiveField(name);
}
const controlKeys = new Set([
  "Enter",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Backspace",
  "Delete",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

function actionText(event: RunEvent, baseUrl: string, format: DraftFormat) {
  if (event.kind !== "action") return;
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
    event.tool === "web_press" &&
    !sensitiveTarget(event) &&
    typeof event.args.key === "string" &&
    controlKeys.has(event.args.key)
      ? event.args.key
      : event.tool === "web_select" && !sensitiveTarget(event) && Array.isArray(event.args.values)
        ? event.args.values.filter((v) => typeof v === "string").join(", ")
        : "";
  return (
    event.tool.split("_").slice(1).join(" ") +
    (target ? " " + target : "") +
    (detail ? " " + detail : "") +
    (event.tool === "web_fill" || event.tool === "screen_type" ? " [supply a test value]" : "")
  );
}

function evidenceRedactor(
  events: readonly RunEvent[],
  runId: string,
  ref: string,
  known?: SecretRedactor
) {
  const redactor = new SecretRedactor();
  const sensitiveValues = new Set(known?.values());
  const otpDigits = new Set<string>();
  let otp = "",
    otpContext = "";
  // Older artifacts can echo form input in a later label or failure reason.
  // Only unnamed inputs use the length threshold; named credentials can be a single digit.
  for (const event of events) {
    if (event.kind !== "action") continue;
    const name = targetName(event);
    const digit =
      event.tool === "web_fill" &&
      typeof event.args.value === "string" &&
      /^\d$/.test(event.args.value) &&
      /\botp\b|one[_ -]?time|verification[_ -]?code|[驗验][證证][碼码]/i.test(name)
        ? event.args.value
        : undefined;
    const context = JSON.stringify([event.actor, event.view, event.step]);
    if (!digit || context !== otpContext) {
      if (otp) sensitiveValues.add(otp);
      otp = "";
    }
    if (digit) {
      otp += digit;
      otpContext = context;
      otpDigits.add(digit);
    }
    const sensitiveInput = (value: string) =>
      name ? SecretRedactor.sensitiveField(name) : value.length >= 4;
    if (event.tool === "web_select" && Array.isArray(event.args.values))
      for (const value of event.args.values)
        if (typeof value === "string" && sensitiveInput(value)) sensitiveValues.add(value);
    for (const [key, value] of Object.entries(event.args)) {
      if (
        typeof value === "string" &&
        !(digit && key === "value") &&
        (SecretRedactor.sensitiveField(key) ||
          (["web_fill", "screen_type"].includes(event.tool) &&
            ["value", "text"].includes(key) &&
            sensitiveInput(value)))
      )
        sensitiveValues.add(value);
    }
  }
  if (otp) sensitiveValues.add(otp);
  redactor.add(sensitiveValues);
  // The run ID is structured metadata. Protect the complete code there; mask
  // individual OTP field values as well in free-form evidence.
  const sharedId = redactor.shareableText(runId);
  const sharedRef = redactor.shareableText(ref);
  redactor.add(otpDigits);
  return { redactor, sharedId, sharedRef };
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
      const { view, ...condition } = event.condition;
      const key = JSON.stringify([event.actor, event.step, event.view ?? view, condition]);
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
        (clean(value) !== value ||
          /\[redacted\]|\*\*\*|\[(?:URL|credentials) omitted\]|https:\/\/redacted\.invalid\//i.test(
            value
          ))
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
  if (run.secretScanFailed)
    throw new DraftUnavailable("Draft export blocked by the run secret scan");
  const finding = "finding" in selector ? run.findings[selector.finding - 1] : undefined;
  if (finding === null) throw new DraftUnavailable("Selected finding has invalid metadata");
  if ("finding" in selector && !finding) throw new Error("Finding does not exist");
  const id = finding?.step ?? ("step" in selector ? selector.step : "");
  const refs = new Set(finding?.eventSeqs);
  const referenced = run.projection.events.filter((e) => refs.has(e.seq));
  const referencedViews = new Set(referenced.map((e) => e.view).filter(Boolean));
  const referencedActors = new Set(referenced.flatMap((e) => (e.actor ? [e.actor] : [])));
  if (!referencedActors.size) {
    for (const event of run.projection.events)
      if (event.kind === "view_opened" && referencedViews.has(event.view) && event.actor)
        referencedActors.add(event.actor);
  }
  const actor =
    finding?.actor ??
    ("actor" in selector ? selector.actor : undefined) ??
    (referencedActors.size === 1 ? [...referencedActors][0] : undefined);
  const matches = run.projection.steps.filter((s) => s.id === id && (!actor || s.actor === actor));
  if (matches.length > 1) throw new Error("Select a unique step and actor");
  const step = matches[0];
  const lane = actor ?? step?.actor;
  const ref =
    "finding" in selector
      ? `finding:${run.run.id}:${selector.finding}`
      : `${run.run.id}/${lane}/${id}`;
  const { redactor, sharedId, sharedRef } = evidenceRedactor(
    run.projection.events,
    run.run.id,
    ref,
    options.redactor
  );
  const clean = (s: string) => redactor.shareableText(s);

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
  } = recordedAssertions(
    finding ? run.projection.events : events,
    finding ? refs : undefined,
    clean
  );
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
  const history = run.projection.events.filter(
    (e) =>
      e.t <= end &&
      (lane
        ? e.actor === lane || (!e.actor && eventIds.has(e.seq))
        : referencedActors.has(e.actor ?? "") || eventIds.has(e.seq))
  );
  const targetView =
    assertionViews.values().next().value ??
    referenced.findLast((e) => e.view)?.view ??
    step?.failureView ??
    events.findLast((e) => e.kind === "action" && e.view)?.view;
  const opened = history.find(
    (e) => e.kind === "view_opened" && e.type === "page" && (!targetView || e.view === targetView)
  );
  const start = opened?.kind === "view_opened" ? clean(new URL(opened.url).pathname) : "/";
  const instructions = options.reproduce ?? finding?.reproductionSteps;
  const groups: { step?: string; actions: string[] }[] = [];
  const recorded: string[] = [];
  if (instructions) {
    const reviewed = instructions.map(clean);
    if (format === "flow" && reviewed.some((value, i) => value !== instructions[i]))
      throw new DraftUnavailable(
        "Reproduction instructions contain private or altered text. Supply reviewed --reproduce instructions"
      );
    groups.push({ step: id, actions: reviewed });
  }
  if (!instructions || format !== "flow") {
    // A failed attempt is redundant only when the same operation subsequently succeeded.
    const successes = new Set<string>();
    if (format === "flow" && !lane && referencedActors.size > 1)
      throw new DraftUnavailable(
        "Reproduction involves multiple actors. Supply reviewed --reproduce instructions"
      );
    const retained = history
      .filter((e): e is Action => e.kind === "action")
      .reverse()
      .filter((event) => {
        const target = event.target?.layer === "semantic" ? event.target : undefined;
        if (
          !event.ok &&
          (!event.target || (target?.role === "document" && typeof event.args.ref === "string"))
        )
          return false;
        const { ref: argRef, ...args } = event.args;
        const key = JSON.stringify([
          event.actor,
          event.step,
          event.view,
          event.tool,
          target?.role,
          target?.name,
          target?.label,
          args,
        ]);
        const ref = target?.ref ?? argRef;
        const point = event.target?.point;
        const locations = [];
        if (typeof ref === "string") locations.push(key + JSON.stringify(ref));
        if (point) locations.push(key + JSON.stringify([point.x, point.y]));
        if (!event.ok) return !locations.some((location) => successes.has(location));
        for (const location of locations) successes.add(location);
        return true;
      })
      .reverse();
    for (const event of retained) {
      const action = actionText(
        event,
        opened?.kind === "view_opened" ? opened.url : "https://example.invalid",
        instructions ? "issue" : format
      );
      if (!action) continue;
      if (format === "flow" && event.view && targetView && event.view !== targetView)
        throw new DraftUnavailable(
          "Reproduction involves multiple views. Author a multi-view flow or supply reviewed --reproduce instructions"
        );
      const label =
        (format !== "flow" && event.view ? "[" + clean(event.view) + "] " : "") +
        clean(action) +
        (event.ok ? "" : " (failed)");
      if (instructions) {
        if (format !== "flow") recorded.push(label);
        continue;
      }
      let group = groups.at(-1);
      if (!group || group.step !== event.step) {
        group = { step: event.step, actions: [] };
        groups.push(group);
      }
      group.actions.push(label);
    }
  }
  if ((groups.length === 0 && opened) || (groups.length > 0 && id && groups.at(-1)?.step !== id))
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
  const issue = options.issueUrl ? sharedUrl(options.issueUrl, clean) : undefined;
  const title = (clean(finding?.title ?? "") || actual || "QA finding").slice(0, 160);
  const scanNote = run.shareable ? "" : "This run has no passing artifact scan.";
  if (format === "flow") {
    if (unsupported && !expected)
      throw new DraftUnavailable(
        "A failed check cannot be exported. Supply the expected result with --expected"
      );
    if (assertionViews.size > 1 && !(options.expected && options.reproduce))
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
      story: "Regression for " + sharedRef + ". " + actual + (issue ? "\nIssue: " + issue : ""),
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
    return {
      title,
      markdownTitle: literal(title),
      body: (scanNote ? "# " + scanNote + "\n" : "") + stringify(flow),
    };
  }
  const prefix = options.artifactBase
    ? sharedUrl(options.artifactBase, clean).replace(/\/?$/, "/")
    : "";
  const linkable = sharedId === run.run.id;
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
    ...(recorded.length
      ? ["Recorded actions:", ...recorded.map((s) => "- " + literal(s)), ""]
      : []),
    "## Expected",
    ...judges.map(literal),
    ...checks.map((check) => {
      const json = JSON.stringify(check);
      const fence = String.fromCharCode(96).repeat(
        1 + Math.max(0, ...[...json.matchAll(/`+/g)].map((m) => m[0].length))
      );
      return fence + " " + json + " " + fence;
    }),
    ...(!checks.length && !judges.length ? ["Expected result was not recorded."] : []),
    "",
    "## Actual",
    literal(actual),
    ...(unsupported ? ["A recorded failure requires a manually authored assertion."] : []),
    "",
    "## Evidence",
    "Source: " + literal(sharedRef),
    ...(issue ? [`[Related issue](${issue})`] : []),
    ...(run.mode === "explore"
      ? []
      : [
          linkable
            ? prefix
              ? `[Run report and replay](${replay})`
              : `Local report: \`${replay}\``
            : "Run link redacted.",
        ]),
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
    ...(scanNote ? [scanNote] : []),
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
