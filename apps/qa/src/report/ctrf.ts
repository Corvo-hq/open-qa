import type { CreateRun, FinishRun } from "@corvo/qa-engine";
import {
  artifactPathSchema,
  projectIdSchema,
  readExecutionSnapshot,
  readResultTrace,
  resultOutcome,
  summarizeAcceptance,
  type ResultTrace,
  type Finding,
} from "@corvo/qa-engine/protocol";
import { extname } from "node:path";
import { artifactScanSchema } from "../artifact-scan";
import { resultCaseId, resultExecutionId } from "../result-trace";
import { projectAttemptAudit, type JudgeReview } from "../attempt-audit";
import type { summarizeTrial } from "../trial-audit";

export interface ReportAttempt {
  run: CreateRun;
  result?: Pick<FinishRun, "verdict" | "reason" | "finishedAt" | "errorReason" | "usage">;
  batchId?: string | null;
  findings?: readonly Finding[];
  judgeReviews?: readonly JudgeReview[];
  quarantined?: boolean;
}

type Status = "passed" | "failed" | "skipped" | "pending" | "other";

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function identity(item: ReportAttempt) {
  const { id, flow, metadata } = item.run;
  const read = readResultTrace(metadata?.resultTrace);
  const trace =
    read.status === "recorded" &&
    read.trace.attemptId === id &&
    read.trace.caseId ===
      resultCaseId(read.trace.projectId, read.trace.traceability?.caseId ?? flow)
      ? read.trace
      : undefined;
  const legacyRetry = projectIdSchema.safeParse(metadata?.retryOf);
  const legacyBatch = projectIdSchema.safeParse(metadata?.batchId);
  return {
    trace,
    readStatus: read.status === "recorded" && !trace ? "invalid" : read.status,
    ...("schemaVersion" in read && { schemaVersion: read.schemaVersion }),
    retryOf: trace ? trace.retryOf : legacyRetry.success ? legacyRetry.data : null,
    batchId:
      item.batchId ?? (trace ? trace.batchId : legacyBatch.success ? legacyBatch.data : null),
  };
}

function caseScope(item: ReportAttempt, trace: ResultTrace | undefined, batchId: string | null) {
  return trace && batchId ? JSON.stringify([trace.projectId, batchId, item.run.flow]) : undefined;
}

function hasCaseDefinition(trace: ResultTrace) {
  return (
    trace.started ||
    trace.caseRevision !== null ||
    trace.acceptance !== undefined ||
    trace.traceability !== undefined
  );
}

function queuedCaseIds(input: readonly ReportAttempt[], related: readonly ReportAttempt[]) {
  const scopes = new Set<string>();
  const candidates = new Map<string, string | null>();
  for (const item of input) {
    const { trace, batchId } = identity(item);
    const scope = caseScope(item, trace, batchId);
    if (trace && scope && !hasCaseDefinition(trace)) scopes.add(scope);
  }
  if (!scopes.size) return candidates;

  for (const item of [...input, ...related]) {
    const { trace, batchId } = identity(item);
    const scope = caseScope(item, trace, batchId);
    if (!trace || !scope || !scopes.has(scope) || !hasCaseDefinition(trace)) continue;
    const known = candidates.get(scope);
    candidates.set(scope, known === undefined || known === trace.caseId ? trace.caseId : null);
  }
  return candidates;
}

export function selectReportAttempts(
  runs: readonly ReportAttempt[],
  id: string,
  batch: boolean
): ReportAttempt[] {
  if (batch) return runs.filter((run) => identity(run).batchId === id);
  if (!runs.some(({ run }) => run.id === id)) return [];
  const links = new Map<string, string[]>();
  for (const item of runs) {
    const retryOf = identity(item).retryOf;
    if (!retryOf) continue;
    const { id } = item.run;
    links.set(id, [...(links.get(id) ?? []), retryOf]);
    links.set(retryOf, [...(links.get(retryOf) ?? []), id]);
  }
  const selected = new Set([id]);
  // Set iteration visits newly added members, including siblings and ancestors.
  for (const member of selected) for (const link of links.get(member) ?? []) selected.add(link);
  return runs.filter(({ run }) => selected.has(run.id));
}

const MIME = new Map([
  [".html", "text/html"],
  [".png", "image/png"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".json", "application/json"],
  [".ndjson", "application/x-ndjson"],
  [".gz", "application/gzip"],
  [".webm", "video/webm"],
]);

function attachments(item: ReportAttempt, trace: ResultTrace | undefined) {
  const scan = artifactScanSchema.safeParse(item.run.metadata?.artifactScan);
  if (!scan.success || scan.data.status !== "passed") return [];
  const references = new Map(trace?.evidence?.map(({ path, ...context }) => [path, context]));
  return Object.entries(scan.data.files)
    .filter(
      ([path, sha256]) =>
        artifactPathSchema.safeParse(path).success && /^[a-f0-9]{64}$/.test(sha256)
    )
    .sort(([a], [b]) => compare(a, b))
    .map(([path, sha256]) => ({
      name: path,
      path: `runs/${item.run.id}/${path}`,
      contentType: MIME.get(extname(path)) ?? "application/octet-stream",
      extra: {
        openQa: {
          sha256,
          context: references.get(path) ?? null,
          ...(path.endsWith(".png") && { shotMasked: references.get(path)?.shotMasked === true }),
        },
      },
    }));
}

function projectAttempt(
  item: ReportAttempt,
  project: string | undefined,
  caseIds: ReadonlyMap<string, string | null>
) {
  const { run, result } = item;
  const { trace, readStatus, schemaVersion, retryOf, batchId } = identity(item);
  const read = readExecutionSnapshot(run.metadata?.executionSnapshot);
  const snapshot = read.status === "recorded" ? read.snapshot : undefined;
  const projectId = trace?.projectId ?? snapshot?.projectId ?? project ?? null;
  const scope = trace && !hasCaseDefinition(trace) ? caseScope(item, trace, batchId) : undefined;
  const testId =
    (scope ? caseIds.get(scope) : undefined) ??
    trace?.caseId ??
    (projectId ? resultCaseId(projectId, run.flow) : null);
  const outcome = resultOutcome(result?.verdict, trace?.outcome, trace?.started);
  const status: Status =
    outcome === "passed" || outcome === "failed" || outcome === "skipped"
      ? outcome
      : outcome === "not-run" || outcome === "unfinished"
        ? "pending"
        : "other";
  const reason = result?.reason ?? null;
  const context = trace?.context;
  const startedAt = trace?.started === false ? null : run.startedAt;
  const finishedAt = result?.finishedAt ?? null;
  const durationMs =
    finishedAt === null || startedAt === null ? null : Math.max(0, finishedAt - startedAt);
  const evidence = attachments(item, trace);
  const legacyTarget = run.metadata?.target;
  return {
    attemptId: run.id,
    status,
    ...(reason !== null && { message: reason }),
    ...(startedAt !== null && { start: Math.floor(startedAt) }),
    ...(finishedAt !== null && { stop: Math.floor(finishedAt) }),
    duration: Math.floor(durationMs ?? 0),
    ...(evidence.length > 0 && { attachments: evidence }),
    extra: {
      openQa: {
        traceStatus: readStatus,
        ...(schemaVersion !== undefined && { traceSchemaVersion: schemaVersion }),
        projectId,
        caseId: testId,
        caseRevision: trace?.caseRevision ?? snapshot?.definitions.flow.sha256 ?? null,
        retryOf,
        batchId,
        trial: trace?.trial ?? null,
        quarantined: item.quarantined ?? null,
        attemptAudit: projectAttemptAudit(run.metadata, result?.usage, item.judgeReviews),
        target:
          trace?.target ??
          snapshot?.target.name ??
          (typeof legacyTarget === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(legacyTarget)
            ? legacyTarget
            : null),
        targetRevision:
          trace?.targetRevision ??
          (snapshot && "revision" in snapshot.target ? snapshot.target.revision : null) ??
          null,
        commit: trace?.commit ?? snapshot?.versions.commit ?? null,
        parameters: trace?.parameters ?? null,
        parameterFingerprint: trace?.parameterFingerprint ?? null,
        environmentFingerprint: trace?.environmentFingerprint ?? null,
        rawVerdict: result?.verdict ?? null,
        rawReason: reason,
        covers: trace?.covers ?? [],
        risk: trace?.traceability?.risk ?? null,
        owner: trace?.traceability?.owner ?? null,
        acceptanceSuite: trace?.acceptance
          ? { source: trace.acceptance.source, revision: trace.acceptance.revision }
          : null,
        ci: {
          pipeline: context?.ci?.pipeline ?? null,
          task: context?.ci?.task ?? null,
          runId: context?.ci?.runId ?? null,
          runUrl: context?.ci?.runUrl ?? null,
        },
        build: { id: context?.build?.id ?? null, url: context?.build?.url ?? null },
        correlation: {
          trace_id: context?.correlation?.traceId ?? null,
          span_id: context?.correlation?.spanId ?? null,
          request_id: context?.correlation?.requestId ?? null,
        },
        productPr: context?.productPr ?? null,
        qa: { issue: context?.qa?.issue ?? null, pr: context?.qa?.pr ?? null },
        defects:
          context?.defects?.flatMap(({ url, acceptance }) => {
            const ids = acceptance.filter((id) => trace?.covers?.includes(id));
            return ids.length ? [{ url, acceptance: ids }] : [];
          }) ?? [],
        findings: (item.findings ?? []).map((finding, index) => ({
          ...finding,
          id: `finding:${run.id}:${index + 1}`,
          evidence: evidence
            .filter(
              ({ name, extra }) =>
                finding.shots.includes(name) ||
                finding.eventSeqs.includes(extra.openQa.context?.eventSeq ?? 0)
            )
            .map(({ path }) => path),
        })),
        engineResult: trace?.engineResult ?? null,
        errorReason: result?.errorReason ?? null,
        outcome,
        startedAt,
        queuedAt: startedAt === null ? run.startedAt : null,
        finishedAt,
        durationMs,
      },
    },
  };
}

/** Build a CTRF 0.3 report from stored attempts. The inputs are safe to reuse from webhooks. */
export function buildCtrfReport(
  input: readonly ReportAttempt[],
  options: {
    id: string;
    project?: string;
    relatedAttempts?: readonly ReportAttempt[];
    trials?: readonly ReturnType<typeof summarizeTrial>[];
    quarantineOverdue?: readonly { flow: string; expiresAt: number }[];
  }
) {
  const records = new Map(input.map((item) => [item.run.id, item]));
  if (records.size !== input.length) throw new Error("Duplicate attempt in QA report");
  const caseIds = queuedCaseIds(input, options.relatedAttempts ?? []);
  const children = new Map<string, ReportAttempt>();
  const roots = new Map<string, ReportAttempt>();
  for (const item of input) {
    const { retryOf } = identity(item);
    if (retryOf) {
      if (children.has(retryOf)) throw new Error(`Multiple retries of QA attempt ${retryOf}`);
      children.set(retryOf, item);
    }
    if (!retryOf || !records.has(retryOf)) roots.set(retryOf ?? item.run.id, item);
  }
  let visited = 0;
  const tests = [...roots.entries()]
    .sort(([a], [b]) => compare(a, b))
    .map(([root, entry]) => {
      const history: (ReturnType<typeof projectAttempt> & { attempt: number })[] = [];
      let item: ReportAttempt | undefined = entry;
      const missingPredecessor = root === entry.run.id ? null : root;
      const executionId = resultExecutionId(root);
      const batches = new Set<string>();
      const projects = new Set<string>();
      while (item) {
        if (item.run.flow !== entry.run.flow) throw new Error(`Retry changes QA flow for ${root}`);
        const { trace, batchId } = identity(item);
        if (trace && !missingPredecessor && trace.executionId !== executionId)
          throw new Error(`Retry changes QA execution ID for ${root}`);
        const attempt = projectAttempt(item, options.project, caseIds);
        if (batchId) batches.add(batchId);
        if (attempt.extra.openQa.projectId) projects.add(attempt.extra.openQa.projectId);
        const ordinal = history.length + (missingPredecessor ? 2 : 1);
        history.push({ ...attempt, attempt: trace?.attempt ?? ordinal });
        visited++;
        item = children.get(item.run.id);
      }
      if (batches.size > 1 || projects.size > 1)
        throw new Error(`Retry changes QA batch or project for ${root}`);
      const { attempt, ...final } = history.pop()!;
      const qa = final.extra.openQa;
      const flaky =
        final.status === "passed" &&
        qa.targetRevision !== null &&
        history.some(
          ({ status, extra: { openQa: prior } }) =>
            status === "failed" &&
            prior.targetRevision === qa.targetRevision &&
            prior.caseRevision === qa.caseRevision &&
            prior.parameterFingerprint === qa.parameterFingerprint &&
            prior.target === qa.target
        );
      const [projectId] = projects;
      const caseId = qa.caseId ?? (projectId ? resultCaseId(projectId, entry.run.flow) : null);
      const complete =
        !missingPredecessor && history.every((row, index) => row.attempt === index + 1);
      return {
        ...final,
        name: entry.run.flow,
        ...(caseId && { testId: caseId }),
        executionId,
        ...(qa.rawVerdict && { rawStatus: qa.rawVerdict }),
        ...(qa.parameters?.device && { device: qa.parameters.device }),
        ...(flaky && { flaky }),
        // CTRF numbers retry history starting at one. Record a missing predecessor
        // explicitly in the extension instead of claiming the history is complete.
        ...(complete &&
          history.length > 0 && {
            retries: history.length,
            retryAttempts: history,
          }),
        extra: {
          openQa: {
            ...qa,
            caseId,
            attempt,
            missingPredecessor,
            ...(!complete && history.length > 0 && { recordedPriorAttempts: history }),
          },
        },
      };
    });
  if (visited !== records.size) throw new Error("Cycle in QA retry history");
  const start = input.reduce((min, item) => Math.min(min, item.run.startedAt), Infinity);
  const stop = input.reduce(
    (max, item) => Math.max(max, item.result?.finishedAt ?? item.run.startedAt),
    0
  );
  const totals = { passed: 0, failed: 0, skipped: 0, pending: 0, other: 0, flaky: 0 };
  const cases = new Set<string>();
  for (const test of tests) {
    totals[test.status]++;
    if (test.flaky) totals.flaky++;
    if (test.testId) cases.add(test.testId);
  }
  return {
    reportFormat: "CTRF",
    specVersion: "0.3.0",
    runId: options.id,
    extra: {
      openQa: {
        schemaVersion: 2,
        trials: options.trials ?? [],
        quarantine: tests.flatMap(({ extra: { openQa: qa }, attemptId }) =>
          qa.quarantined && qa.outcome !== "passed"
            ? [{ attemptId, caseId: qa.caseId, outcome: qa.outcome, covers: qa.covers }]
            : []
        ),
        acceptance: summarizeAcceptance(
          input.map((item) => ({
            attemptId: item.run.id,
            flow: item.run.flow,
            trace: identity(item).trace,
            verdict: item.result?.verdict,
            reason: item.result?.reason,
          }))
        ),
      },
    },
    results: {
      tool: { name: "open-qa" },
      summary: {
        tests: tests.length,
        ...totals,
        start: Number.isFinite(start) ? Math.floor(start) : 0,
        stop: Math.floor(stop),
        extra: {
          openQa: {
            uniqueCases: cases.size,
            unidentifiedExecutions: tests.filter((test) => !test.testId).length,
            ...(options.quarantineOverdue?.length && {
              quarantineOverdue: options.quarantineOverdue,
            }),
          },
        },
      },
      tests,
    },
  };
}
