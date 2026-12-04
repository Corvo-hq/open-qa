import { resolve } from "node:path";
import { userInfo } from "node:os";
import {
  quarantinePolicySchema,
  SecretRedactor,
  type FlowStatusStore,
  type RepeatResult,
} from "@corvo/qa-engine";
import { QaDatabase, publicId } from "./db/database";
import { PgFlowStatus } from "./db/flow-status";
import { loadConfig, loadFlowDocuments } from "./flow-loader";
import { resultCaseId } from "./result-trace";
import { PgTrialAudit } from "./db/trial-audit";

export function printRepeat(result: RepeatResult | null, output: (line: string) => void) {
  if (!result) {
    output("No saved repeat result. Run --repeat to check whether the flow can be released.");
    return;
  }
  const canceled = result.runs.filter((run) => run.verdict === "canceled").length;
  const completed = result.runs.length - canceled;
  const passed = result.runs.filter((run) => run.verdict === "passed").length;
  output(
    `Latest repeat · ${new Date(result.finishedAt).toISOString()} · target ${result.target} · ${completed}/${result.requested} completed · ${canceled} canceled · ${passed}/${completed} passed (${completed ? ((passed / completed) * 100).toFixed(1) : "0.0"}%)`
  );
  for (const [index, run] of result.runs.entries())
    output(`  ${index + 1}. ${run.runId} · ${run.verdict} · ${run.category ?? "unclassified"}`);
}
export async function quarantineCommand(
  action: "list" | "release",
  flow: string | undefined,
  options: {
    project?: string;
    root?: string;
    generation?: string;
    reason?: string;
    group?: string;
    flow?: string;
  } = {},
  adapters: { store?: FlowStatusStore; output?: (line: string) => void } = {}
): Promise<number> {
  const output = adapters.output ?? console.log;
  let database: QaDatabase | undefined;
  try {
    let store = adapters.store;
    const root = resolve(options.root ?? ".qa");
    const config = !store ? await loadConfig(root) : undefined;
    const project = options.project ?? process.env.QA_PROJECT_ID ?? config?.projectId;
    if (!store) {
      if (!publicId.safeParse(project).success)
        throw new Error("Quarantine requires a valid QA project ID");
      if (!process.env.QA_DATABASE_URL) throw new Error("Quarantine requires QA_DATABASE_URL");
      database = new QaDatabase(process.env.QA_DATABASE_URL);
      store = new PgFlowStatus(database, project!);
    }
    if (action === "list") {
      if (options.flow !== undefined) {
        if (!(store instanceof PgFlowStatus)) {
          output("Quarantine audit history requires PostgreSQL");
          return 1;
        }
        const [row] = await store.list([options.flow]);
        if (row?.quarantineDeadline?.overdue)
          output(
            JSON.stringify({
              action: "quarantine-status",
              flow: row.flow,
              generation: row.generation,
              ...row.quarantineDeadline,
            })
          );
        for (const decision of await store.quarantineHistory(options.flow))
          output(JSON.stringify(decision));
        return 0;
      }
      const rows = await store.list();
      if (!rows.length) output("No quarantined flows");
      for (const row of rows) {
        output(
          `${row.flow} · quarantined${row.quarantineDeadline?.overdue ? " · overdue" : ""} · generation ${row.generation ?? "unknown"} · flaky streak ${row.flakyStreak} · owner ${row.owner ?? "unassigned"}`
        );
        printRepeat(row.latestRepeat, output);
        if (store instanceof PgFlowStatus)
          for (const decision of await store.quarantineHistory(row.flow))
            output(JSON.stringify(decision));
      }
      return 0;
    }
    if (!flow) throw new Error("quarantine release requires a flow");
    if (!store.release) throw new Error("Quarantine release is unavailable");
    const groupId = options.group ?? "";
    const history =
      database && groupId && (await new PgTrialAudit(database, project!).get(groupId));
    const targets = config?.targets;
    const target =
      history && targets && Object.hasOwn(targets, history.group.target)
        ? targets[history.group.target]
        : undefined;
    const document =
      config &&
      (await loadFlowDocuments(root, root, () => {})).find((item) => item.flow.key === flow);
    const generation = Number(options.generation?.trim() || NaN);
    const decision = await store.release(flow, {
      generation: Number.isSafeInteger(generation) && generation >= 0 ? generation : -1,
      groupId,
      actor: userInfo().username,
      reason: new SecretRedactor().text(options.reason ?? ""),
      policy: config?.quarantine ?? quarantinePolicySchema.parse({}),
      caseId:
        document && project && target
          ? resultCaseId(project, document.flow.traceability?.caseId ?? flow)
          : undefined,
      revision: document?.definitions.flow.sha256,
      targetRevision: target?.revision ?? null,
    });
    if (!decision.ok) {
      output(`Quarantine release denied · ${decision.reason}`);
      return 1;
    }
    const row = decision.status;
    output(`${row.flow} · active · flaky streak reset`);
    printRepeat(row.latestRepeat, output);
    return 0;
  } catch {
    // PostgreSQL/parser errors can contain credentials or recorded content.
    throw new Error(
      "QA quarantine command failed; check the project ID, QA_DATABASE_URL and applied migrations"
    );
  } finally {
    await database?.close();
  }
}
