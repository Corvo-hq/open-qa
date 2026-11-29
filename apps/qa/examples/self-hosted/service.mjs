import process from "node:process";
import console from "node:console";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { QaDatabase, migrateQa } from "@corvo/qa/postgres";
import { startQaServer } from "@corvo/qa/server";
import { configuration, initialize, project } from "./config.mjs";
import { DiskObjects } from "./objects.mjs";
import { fakeWorker } from "./fake-worker.mjs";

const [command, directory, databaseUrl] = process.argv.slice(2);
if (!directory || !["init", "migrate", "api", "worker"].includes(command))
  throw new Error(
    "Usage: node service.mjs init|migrate|api|worker <private-state-directory> [local-database-url]"
  );
const root = path.resolve(directory);
if (command === "init") {
  await initialize(root, databaseUrl);
  console.log("Initialized synthetic configuration and one-hour local tokens");
} else {
  const config = await configuration(root);
  const db = new QaDatabase(config.databaseUrl);
  const objects = new DiskObjects(path.join(root, "objects"));
  if (command === "migrate") {
    try {
      await migrateQa(db);
    } finally {
      await db.close();
    }
    console.log("Migrations applied");
  } else {
    await db.pool.query("SELECT 1 FROM qa.worker_slots LIMIT 1");
    let close;
    let worker;
    if (command === "api") {
      const unavailable = async () => {
        throw new Error("Credential storage is disabled in the synthetic example");
      };
      const api = startQaServer({
        db,
        objects,
        auth: config.auth,
        hostname: "127.0.0.1",
        port: config.port,
        projects: { [project]: { secretProject: "unused" } },
        secrets: { addVersion: unavailable, revoke: unavailable },
        alert: async () => console.error("QA lease requires operator recovery"),
      });
      if (!api.server.listening) await once(api.server, "listening");
      close = () => api.close();
      console.log(JSON.stringify({ ready: "api", port: api.server.address().port }));
    } else {
      worker = fakeWorker(db, objects, root);
      close = () => worker.stop();
      console.log(JSON.stringify({ ready: "worker", owner: worker.owner }));
    }
    const health = createServer(async (request, response) => {
      if (request.method !== "GET" || request.url !== "/healthz") {
        response.writeHead(404).end();
        return;
      }
      try {
        await db.pool.query("SELECT 1 FROM qa.worker_slots LIMIT 1");
        response
          .writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" })
          .end('{"status":"ready"}');
      } catch {
        response.writeHead(503).end();
      }
    });
    health.listen(0, "127.0.0.1");
    await once(health, "listening");
    console.log(JSON.stringify({ healthPort: health.address().port }));
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      await new Promise((resolve, reject) =>
        health.close((error) => (error ? reject(error) : resolve()))
      );
      await close();
      await db.close();
    };
    for (const signal of ["SIGTERM", "SIGINT"])
      process.once(signal, () => {
        void shutdown();
      });
  }
}
