import { FileRunStore } from "./adapters/file-run-store";
import { QaDatabase } from "./db/database";
import { PgQueries } from "./db/queries";
import { publicId } from "./public-id";
import { buildCtrfReport, selectReportAttempts } from "./report/ctrf";

export async function exportCommand(
  input: string,
  options: { batch?: boolean; root?: string; postgres?: boolean; project?: string }
): Promise<number> {
  const id = publicId.parse(input);
  let project = options.project;
  const batch = options.batch ?? false;
  let candidates;
  if (options.postgres) {
    project = project ?? process.env.QA_PROJECT_ID;
    if (!publicId.safeParse(project).success || !process.env.QA_DATABASE_URL)
      throw new Error("PostgreSQL export requires a project ID and QA_DATABASE_URL");
    let database: QaDatabase | undefined;
    try {
      database = new QaDatabase(process.env.QA_DATABASE_URL);
      candidates = await new PgQueries(database, project!).reportAttempts(id, batch);
    } catch {
      throw new Error("Could not read PostgreSQL QA results for export");
    } finally {
      await database?.close();
    }
  } else {
    if (project !== undefined) publicId.parse(project);
    const store = new FileRunStore(options.root);
    if (!batch && !(await store.getRun(id))) throw new Error(`Run not found: ${id}`);
    candidates = await store.listRuns(Number.MAX_SAFE_INTEGER);
  }
  const attempts = selectReportAttempts(candidates, id, batch);
  if (!attempts.length) throw new Error(`${batch ? "Batch" : "Run"} not found: ${id}`);
  const report = buildCtrfReport(attempts, {
    id,
    project,
    ...(!batch && { relatedAttempts: candidates }),
  });
  console.log(JSON.stringify(report, null, 2));
  return 0;
}
