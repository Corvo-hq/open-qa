import { resolve } from "node:path";
import type { FlowStatusStore, RepeatResult } from "@corvo/qa-engine";
import { QaDatabase, publicId } from "./db/database";
import { PgFlowStatus } from "./db/flow-status";
import { loadConfig } from "./flow-loader";

export function printRepeat(result: RepeatResult | null, output: (line: string) => void) {
  if (!result) {
    output("No saved repeat result. Run --repeat before releasing this flow.");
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
  options: { project?: string; root?: string } = {},
  adapters: { store?: FlowStatusStore; output?: (line: string) => void } = {}
): Promise<number> {
  const output = adapters.output ?? console.log;
  let database: QaDatabase | undefined;
  try {
    let store = adapters.store;
    if (!store) {
      const project =
        options.project ??
        process.env.QA_PROJECT_ID ??
        (await loadConfig(resolve(options.root ?? ".qa"))).projectId;
      if (!publicId.safeParse(project).success)
        throw new Error("Quarantine requires a valid QA project ID");
      if (!process.env.QA_DATABASE_URL) throw new Error("Quarantine requires QA_DATABASE_URL");
      database = new QaDatabase(process.env.QA_DATABASE_URL);
      store = new PgFlowStatus(database, project!);
    }
    if (action === "list") {
      const rows = await store.list();
      if (!rows.length) output("No quarantined flows");
      for (const row of rows) {
        output(
          `${row.flow} · quarantined · flaky streak ${row.flakyStreak} · owner ${row.owner ?? "unassigned"}`
        );
        printRepeat(row.latestRepeat, output);
      }
      return 0;
    }
    if (!flow) throw new Error("quarantine release requires a flow");
    const current = await store.get(flow);
    if (current?.status === "active") {
      output(`${current.flow} · already active · flaky streak unchanged (${current.flakyStreak})`);
      printRepeat(current.latestRepeat, output);
      return 0;
    }
    const row = await store.release(flow);
    if (!row) {
      output("Flow has no recorded quarantine state");
      return 1;
    }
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
