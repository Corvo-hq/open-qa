import { userInfo } from "node:os";
import { resolve } from "node:path";
import { SecretRedactor } from "@corvo/qa-engine";
import { readResultTrace } from "@corvo/qa-engine/protocol";
import { FileRunStore } from "./adapters/file-run-store";
import { FileTrialAudit } from "./adapters/file-trial-audit";
import { attemptAuditSchema, judgeReviewSchema } from "./attempt-audit";
import { QaDatabase } from "./db/database";
import { PgQueries } from "./db/queries";
import { PgTrialAudit } from "./db/trial-audit";
import { loadConfig } from "./flow-loader";
import { recordJudgeReview } from "./judge-review-store";
import { publicId } from "./public-id";
import { printTrial, summarizeTrial } from "./trial-audit";

interface AuditOptions {
  root?: string;
  postgres?: boolean;
  project?: string;
}

async function auditScope(options: AuditOptions) {
  const root = resolve(options.root ?? ".qa");
  const config = await loadConfig(root);
  const project = publicId.parse(
    options.project ??
      (options.postgres ? process.env.QA_PROJECT_ID : undefined) ??
      config.projectId ??
      (options.postgres ? undefined : "local")
  );
  const url = options.postgres ? process.env.QA_DATABASE_URL : undefined;
  if (options.postgres && !url) throw new Error("PostgreSQL audit requires QA_DATABASE_URL");
  return { root, config, project, database: url ? new QaDatabase(url) : undefined };
}

export async function trialCommand(
  groupId: string | undefined,
  options: AuditOptions & { flow?: string }
) {
  const { root, project, database } = await auditScope(options);
  try {
    const store = database
      ? new PgTrialAudit(database, project)
      : new FileTrialAudit(root, project);
    if (groupId === undefined) {
      for (const group of await store.list(options.flow)) console.log(JSON.stringify(group));
    } else {
      const history = await store.get(groupId);
      if (!history) throw new Error("Trial group not found");
      const summary = summarizeTrial(history);
      printTrial(summary, console.log);
      console.log(JSON.stringify(summary, null, 2));
    }
    return 0;
  } finally {
    await database?.close();
  }
}

export async function judgeReviewCommand(
  input: string,
  seq: string,
  options: AuditOptions & { verdict?: string; reason?: string }
) {
  const attemptId = publicId.parse(input);
  const { root, config, project, database } = await auditScope(options);
  try {
    const actor = userInfo().username;
    if (!config.judgeReviewers?.includes(actor)) throw new Error("Judge reviewer is unauthorized");
    const decision = judgeReviewSchema.safeParse({
      schemaVersion: 1,
      eventSeq: Number(seq),
      actor,
      at: Date.now(),
      verdict: options.verdict,
      reason: new SecretRedactor().text(options.reason ?? ""),
    });
    if (!decision.success)
      throw new Error("A judge event sequence, human verdict and review reason are required");
    const store = database ? new PgQueries(database, project) : new FileRunStore(root);
    const attempt = await store.getRun(attemptId);
    const trace = readResultTrace(attempt?.run.metadata?.resultTrace);
    const audit = attemptAuditSchema.safeParse(attempt?.run.metadata?.attemptAudit);
    if (
      !attempt?.result ||
      trace.status !== "recorded" ||
      trace.trace.projectId !== project ||
      !audit.success ||
      !audit.data.judges.some(({ eventSeq }) => eventSeq === decision.data.eventSeq)
    )
      throw new Error("Finished judge evidence was not found in this project");
    await recordJudgeReview(root, database, project, attemptId, decision.data);
    console.log(
      `Judge review saved · ${attemptId} · event ${decision.data.eventSeq} · ${decision.data.verdict}`
    );
    return 0;
  } finally {
    await database?.close();
  }
}
