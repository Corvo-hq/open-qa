import { setTimeout as delay } from "node:timers/promises";
import { QaDatabase, migrateQa } from "../database";

const db = new QaDatabase(process.env.QA_DATABASE_URL!);
const admin = new QaDatabase(process.env.QA_DATABASE_URL!);
let rejected = false;
try {
  if (process.argv[2] === "migration") {
    const connect = db.pool.connect.bind(db.pool);
    db.pool.connect = async () => {
      const client = await connect();
      client.query = new Proxy(client.query, {
        async apply(target, thisArg, args) {
          const result = await Reflect.apply(target, thisArg, args);
          if (args[0] === "SELECT pg_advisory_lock(1037, 0)") {
            const { rows } = await admin.pool.query(
              "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND query='SELECT pg_advisory_lock(1037, 0)'"
            );
            await admin.pool.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
            await delay(200);
          }
          return result;
        },
      });
      return client;
    };
    await migrateQa(db);
  } else {
    await db.transaction(async (client) => {
      const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await admin.pool.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
      await delay(200);
      await client.query("SELECT 1");
    });
  }
} catch {
  rejected = true;
} finally {
  await db.close();
  await admin.close();
}
process.send?.({ rejected, alive: true }, () => process.disconnect?.());
