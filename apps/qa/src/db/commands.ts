import { readFile } from "node:fs/promises";
import { QaDatabase, migrateQa } from "./database";
import { importResources } from "./resources";

async function main() {
  const url = process.env.QA_DATABASE_URL;
  if (!url) throw new Error("Set QA_DATABASE_URL before running database commands");
  const db = new QaDatabase(url, process.argv[2] === "migrate" ? { statement_timeout: 0 } : {});
  try {
    if (process.argv[2] === "migrate") {
      await migrateQa(db);
      console.log("QA PostgreSQL migrations applied");
    } else if (process.argv[2] === "import-resources") {
      const project = process.env.QA_PROJECT_ID;
      const file = process.argv[3];
      if (!project || !file) throw new Error("Set QA_PROJECT_ID and pass a resource manifest path");
      let manifest: unknown;
      try {
        manifest = JSON.parse(await readFile(file, "utf8"));
      } catch {
        throw new Error("Could not read resource manifest JSON");
      }
      const count = await importResources(db, project, manifest);
      console.log(`Imported ${count} QA resource references`);
    } else throw new Error("Expected migrate or import-resources");
  } finally {
    await db.close();
  }
}
main().catch(() => {
  // pg errors can contain connection URLs, SQL parameters and credential references.
  console.error(
    "QA database command failed. Check QA_DATABASE_URL, connectivity, migrations and the resource manifest; see apps/qa/docs/postgresql.md"
  );
  process.exitCode = 1;
});
