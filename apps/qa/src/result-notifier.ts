import { createHash } from "node:crypto";
import { z } from "zod";
import type { BatchSummary, Notifier } from "@corvo/qa-engine";
import { publicReportUrl } from "./public-report-url";

const repository = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/)
  .max(200)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".."));
const common = {
  checkContext: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/)
    .optional(),
  repository,
  commit: z.string().regex(/^[a-f0-9]{40,64}$/),
  target: z.string().regex(/^[a-zA-Z][a-zA-Z0-9.-]{0,63}$/),
};
export const resultContextSchema = z.discriminatedUnion("source", [
  z.strictObject({ ...common, source: z.literal("staging"), target: z.literal("staging") }),
  z.strictObject({
    ...common,
    source: z.literal("pr-label"),
    pullRequest: z.number().int().positive(),
  }),
  z.strictObject({
    ...common,
    source: z.literal("new-flow"),
    pullRequest: z.number().int().positive(),
  }),
  z.strictObject({ ...common, source: z.literal("nightly") }),
  z.strictObject({ ...common, source: z.literal("remote") }),
]);
export type ResultContext = z.infer<typeof resultContextSchema>;
export type ResultChannel = "commit" | "pr" | "discord";
export type QaComment = { id: number; body: string; appId: number | null };
type Pr = { repository: string; pullRequest: number };
export interface ResultTransports {
  github: {
    appId: number;
    status(
      input: {
        repository: string;
        sha: string;
        context: string;
        state: "success" | "failure" | "error";
        description: string;
        targetUrl?: string;
      },
      signal: AbortSignal
    ): Promise<void>;
    comments(
      input: Pr & { page: number },
      signal: AbortSignal
    ): Promise<{ comments: QaComment[]; nextPage?: number }>;
    createComment(input: Pr & { body: string }, signal: AbortSignal): Promise<void>;
    updateComment(input: Pr & { id: number; body: string }, signal: AbortSignal): Promise<void>;
  };
  discord: {
    send(
      input: { content: string; allowedMentions: { parse: [] } },
      signal: AbortSignal
    ): Promise<void>;
  };
}
export interface ResultPresentation {
  publicOrigins?: readonly string[];
  details?: Readonly<Record<string, { flow: string; replayUrl?: string }>>;
}
export function resultChannels(context: ResultContext): ResultChannel[] {
  switch (context.source) {
    case "staging":
      return ["commit", "discord"];
    case "pr-label":
    case "new-flow":
      return ["pr"];
    case "nightly":
      return ["discord"];
    case "remote":
      return [];
  }
}
export function resultMarker(projectId: string, source: "pr-label" | "new-flow", flow?: string) {
  if (source === "new-flow" && !flow) throw new Error("Missing new-flow identity");
  const suffix =
    source === "new-flow" ? `:new-flow:${createHash("sha256").update(flow!).digest("hex")}` : "";
  return `<!-- open-qa:result:${createHash("sha256").update(projectId).digest("hex")}${suffix} -->`;
}
function counts(summary: BatchSummary) {
  const budgets = summary.runs.filter((run) => run.errorReason === "budget").length;
  const failed = summary.runs.filter((run) => run.verdict === "failed").length;
  const errors = summary.runs.filter((run) => run.verdict === "error").length;
  const other = summary.runs.filter(
    (run) => run.verdict === "inconclusive" || run.verdict === "canceled"
  ).length;
  return `${summary.runs.length}${summary.quarantined ? " blocking" : ""} flow${summary.runs.length === 1 ? "" : "s"}, ${failed} failed, ${errors} error${errors === 1 ? "" : "s"}${other ? `, ${other} inconclusive/canceled` : ""}${budgets ? `, ${budgets} budget exhausted` : ""}${summary.quarantined ? `; ${summary.quarantined} quarantined` : ""}`;
}
function render(
  summary: BatchSummary,
  context: ResultContext,
  options: ResultPresentation,
  limit: number
) {
  const label =
    context.source === "nightly" ? "Nightly" : context.source === "new-flow" ? "New flow" : "Smoke";
  let body = `${label} · ${context.target} · ${context.commit.slice(0, 7)} · ${counts(summary)}`;
  if (context.source === "new-flow")
    body += "\nPlease confirm the first run using the report and replay.";
  const sorted = [...summary.runs].sort(
    (a, b) => Number(a.verdict === "passed") - Number(b.verdict === "passed")
  );
  for (const [index, run] of sorted.entries()) {
    const detail = options.details?.[run.runId];
    const flow =
      detail?.flow && /^[a-z][a-z0-9.-]{0,79}$/i.test(detail.flow) ? detail.flow : "flow";
    let line = `\n- ${flow}: ${run.verdict}${run.errorReason === "budget" ? " (budget exhausted)" : ""}`;
    if (run.verdict !== "passed" || context.source === "new-flow") {
      for (const [label, candidate] of [
        ["Report", run.reportUrl],
        ["Replay", detail?.replayUrl],
      ] as const) {
        const url = publicReportUrl(candidate, options.publicOrigins ?? []);
        if (url && url.length <= 500) line += `\n  ${label}: ${url}`;
      }
    }
    if (body.length + line.length > limit - 60) {
      const omitted = sorted.length - index;
      body += `\n${omitted} more flow${omitted === 1 ? "" : "s"} omitted.`;
      break;
    }
    body += line;
  }
  return body;
}
// A transport must honor cancellation and bound its response body; errors never cross this boundary.
abstract class ResultAdapter implements Notifier {
  async notify(summary: BatchSummary): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.deliver(summary, controller.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("QA result delivery failed"));
          }, 5000);
        }),
      ]);
    } catch {
      throw new Error("QA result delivery failed");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  protected abstract deliver(summary: BatchSummary, signal: AbortSignal): Promise<void>;
}
export class GitHubCommitStatusNotifier extends ResultAdapter {
  constructor(
    private readonly context: ResultContext,
    private readonly transport: ResultTransports["github"],
    private readonly options: ResultPresentation = {}
  ) {
    super();
  }
  protected async deliver(summary: BatchSummary, signal: AbortSignal) {
    const failed = summary.runs.some((run) => run.verdict === "failed");
    const passed = summary.runs.every((run) => run.verdict === "passed");
    const targetUrl = summary.runs
      .filter((run) => run.verdict !== "passed")
      .map((run) => publicReportUrl(run.reportUrl, this.options.publicOrigins ?? []))
      .find(Boolean);
    await this.transport.status(
      {
        repository: this.context.repository,
        sha: this.context.commit,
        context: this.context.checkContext ?? "open-qa/smoke",
        state: passed ? "success" : failed ? "failure" : "error",
        description: `${counts(summary)}${summary.quarantineOverdue ? `, ${summary.quarantineOverdue} overdue` : ""}`,
        ...(targetUrl && { targetUrl }),
      },
      signal
    );
  }
}
export class GitHubPrCommentNotifier extends ResultAdapter {
  constructor(
    private readonly projectId: string,
    private readonly context: Extract<ResultContext, { pullRequest: number }>,
    private readonly transport: ResultTransports["github"],
    private readonly options: ResultPresentation = {}
  ) {
    super();
  }
  override async notify(summary: BatchSummary) {
    if (this.context.source !== "new-flow") return super.notify(summary);
    const groups = new Map<string, BatchSummary["runs"]>();
    for (const run of summary.runs) {
      const flow = this.options.details?.[run.runId]?.flow;
      if (!flow) throw new Error("QA result delivery failed");
      groups.set(flow, [...(groups.get(flow) ?? []), run]);
    }
    // Each flow gets its own cancellation/deadline, including direct adapter callers.
    for (const runs of groups.values()) await super.notify({ ...summary, runs });
  }
  protected async deliver(summary: BatchSummary, signal: AbortSignal) {
    const flow =
      this.context.source === "new-flow"
        ? this.options.details?.[summary.runs[0]!.runId]?.flow
        : undefined;
    await this.upsert(summary, signal, flow);
  }
  private async upsert(summary: BatchSummary, signal: AbortSignal, flow?: string) {
    const pr = { repository: this.context.repository, pullRequest: this.context.pullRequest };
    const marker = resultMarker(this.projectId, this.context.source, flow);
    const body = `${marker}\n${render(summary, this.context, this.options, 60_000)}`;
    let page: number | undefined = 1;
    for (let visited = 0; page !== undefined && visited < 100; visited++) {
      signal.throwIfAborted();
      const result = await this.transport.comments({ ...pr, page }, signal);
      const existing = result.comments.find(
        (comment) =>
          comment.appId === this.transport.appId && comment.body.startsWith(`${marker}\n`)
      );
      signal.throwIfAborted();
      if (existing) {
        await this.transport.updateComment({ ...pr, id: existing.id, body }, signal);
        return;
      }
      if (
        result.nextPage !== undefined &&
        (!Number.isSafeInteger(result.nextPage) || result.nextPage <= page)
      )
        throw new Error("Invalid comment pagination");
      page = result.nextPage;
    }
    if (page !== undefined) throw new Error("Comment search limit exceeded");
    signal.throwIfAborted();
    await this.transport.createComment({ ...pr, body }, signal);
  }
}
export class DiscordResultNotifier extends ResultAdapter {
  constructor(
    private readonly context: ResultContext,
    private readonly transport: ResultTransports["discord"],
    private readonly options: ResultPresentation = {}
  ) {
    super();
  }
  protected async deliver(summary: BatchSummary, signal: AbortSignal) {
    await this.transport.send(
      {
        content: render(summary, this.context, this.options, 2000),
        allowedMentions: { parse: [] },
      },
      signal
    );
  }
}
export function resultNotifiers(
  projectId: string,
  context: ResultContext,
  transports: ResultTransports,
  options: ResultPresentation = {}
): Partial<Record<ResultChannel, Notifier>> {
  const parsed = resultContextSchema.safeParse(context);
  if (!parsed.success) throw new Error("Invalid QA result context");
  context = parsed.data;
  if (context.source === "remote") return {};
  if (context.source === "pr-label" || context.source === "new-flow")
    return { pr: new GitHubPrCommentNotifier(projectId, context, transports.github, options) };
  return {
    ...(context.source === "staging" && {
      commit: new GitHubCommitStatusNotifier(context, transports.github, options),
    }),
    discord: new DiscordResultNotifier(context, transports.discord, options),
  };
}
