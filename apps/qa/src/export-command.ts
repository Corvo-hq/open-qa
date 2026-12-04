import { readResultTrace } from "@corvo/qa-engine/protocol";
import { FileRunStore } from "./adapters/file-run-store";
import { FileTrialAudit } from "./adapters/file-trial-audit";
import { QaDatabase } from "./db/database";
import { PgQueries } from "./db/queries";
import { PgTrialAudit } from "./db/trial-audit";
import { loadConfig } from "./flow-loader";
import { readJudgeReviews } from "./judge-review-store";
import { publicId } from "./public-id";
import { buildCtrfReport, selectReportAttempts } from "./report/ctrf";
import { PgFlowStatus } from "./db/flow-status";
import { summarizeTrial, type TrialGroup } from "./trial-audit";

export async function exportCommand(
  input: string,
  options: { batch?: boolean; root?: string; postgres?: boolean; project?: string }
): Promise<number> {
  const id = publicId.parse(input);
  const root = options.root ?? ".qa";
  const batch = options.batch ?? false;
  const config = await loadConfig(root).catch(() => undefined);
  const project =
    options.project ??
    (options.postgres ? process.env.QA_PROJECT_ID : undefined) ??
    config?.projectId;
  if (project !== undefined) publicId.parse(project);
  let database: QaDatabase | undefined;
  if (options.postgres) {
    if (!project || !process.env.QA_DATABASE_URL)
      throw new Error("PostgreSQL export requires a project ID and QA_DATABASE_URL");
    database = new QaDatabase(process.env.QA_DATABASE_URL);
  }
  try {
    const candidates = database
      ? await new PgQueries(database, project!).reportAttempts(id, batch)
      : await new FileRunStore(root).listRuns(Number.MAX_SAFE_INTEGER);
    const attempts = selectReportAttempts(candidates, id, batch);
    const trialScope = (scope: string) =>
      database ? new PgTrialAudit(database, scope) : new FileTrialAudit(root, scope);
    const groups = new Map<string, Pick<TrialGroup, "projectId" | "groupId">>();
    const addGroup = (projectId: string, groupId: string) =>
      groups.set(JSON.stringify([projectId, groupId]), { projectId, groupId });
    const attemptScopes = new Map<string, string>();
    for (const { run } of attempts) {
      const trace = readResultTrace(run.metadata?.resultTrace);
      if (trace.status !== "recorded") continue;
      const { projectId, trial } = trace.trace;
      attemptScopes.set(run.id, projectId);
      if (trial) addGroup(projectId, trial.groupId);
    }
    if (batch)
      for (const scope of new Set([project ?? "local", ...attemptScopes.values()]))
        for (const group of await trialScope(scope).list())
          if (group.batchId === id) addGroup(scope, group.groupId);
    const trials = [];
    const quarantined = new Map<string, boolean>();
    for (const { projectId, groupId } of groups.values()) {
      const history = await trialScope(projectId).get(groupId);
      if (!history) continue;
      trials.push(summarizeTrial(history));
      for (const receipt of history.receipts)
        if (receipt.kind === "trial-finished")
          quarantined.set(receipt.attemptId, receipt.quarantined);
    }
    if (!attempts.length && !trials.length)
      throw new Error(`${batch ? "Batch" : "Run"} not found: ${id}`);
    const reviewed = await Promise.all(
      attempts.map(async (item) => {
        const scope = attemptScopes.get(item.run.id);
        const local = item.run.metadata?.flowQuarantined;
        return {
          ...item,
          quarantined:
            ("quarantined" in item ? item.quarantined : undefined) ??
            quarantined.get(item.run.id) ??
            (typeof local === "boolean" ? local : undefined),
          judgeReviews: scope ? await readJudgeReviews(root, database, scope, item.run.id) : [],
        };
      })
    );
    const overdue = new Map<string, number>();
    if (database) {
      const flows = new Set([
        ...attempts.map(({ run }) => run.flow),
        ...trials.map(({ group }) => group.flow),
      ]);
      const quarantines = await new PgFlowStatus(database, project!).list([...flows]);
      for (const { flow, quarantineDeadline } of quarantines)
        if (quarantineDeadline?.overdue) overdue.set(flow, quarantineDeadline.expiresAt);
    } else {
      for (const { run } of attempts) {
        const expiresAt = run.metadata?.flowQuarantineOverdueSince;
        if (typeof expiresAt === "number") overdue.set(run.flow, expiresAt);
      }
    }
    console.log(
      JSON.stringify(
        buildCtrfReport(reviewed, {
          id,
          project,
          trials,
          quarantineOverdue: [...overdue].map(([flow, expiresAt]) => ({ flow, expiresAt })),
          ...(!batch && { relatedAttempts: candidates }),
        }),
        null,
        2
      )
    );
    return 0;
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- PostgreSQL errors can include credentials or private evidence.
    if (database) throw new Error("Could not read PostgreSQL QA results for export");
    throw error;
  } finally {
    await database?.close();
  }
}
