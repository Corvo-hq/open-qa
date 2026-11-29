import { QaDatabase } from "../database";
import { DbLeasePool } from "../../adapters/db-lease-pool";

const db = new QaDatabase(process.env.QA_DATABASE_URL!);
const pool = new DbLeasePool(db, process.env.QA_PROJECT_ID!, "crashed-worker", async () => ({
  email: "fake@example.test",
}));
const lease = await pool.acquire({ runId: "r1", actor: "alice", resources: ["a1"], timeoutMs: 0 });
process.send?.(lease);
// The parent kills this process to test that a lost worker never releases capabilities implicitly.
setInterval(() => {}, 1000);
