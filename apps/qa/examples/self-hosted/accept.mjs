/* global fetch */
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { QaDatabase } from "@corvo/qa/postgres";
import { initialize, project } from "./config.mjs";
import { digest, DiskObjects } from "./objects.mjs";
import { revision, report } from "./fake-worker.mjs";

const exec = promisify(execFile);
const root = path.resolve(`accept-${randomUUID()}`);
const container = `open-qa-self-hosted-${randomUUID()}`;
const children = new Set();
let db;
async function until(check, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}
function launch(command) {
  const child = spawn(process.execPath, ["service.mjs", command, root], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: root },
  });
  children.add(child);
  const state = { child, messages: [], output: "" };
  child.stdout.on("data", (data) => {
    state.output += data.toString();
    const lines = state.output.split("\n");
    state.output = lines.pop();
    for (const line of lines) {
      try {
        state.messages.push(JSON.parse(line));
      } catch {
        /* Plain lifecycle messages are not protocol records. */
      }
    }
  });
  child.stderr.resume();
  state.exited = once(child, "exit").then(([code, signal]) => {
    children.delete(child);
    return { code, signal };
  });
  state.ready = async () => {
    await until(() => {
      assert.equal(child.exitCode, null, `${command} exited before readiness`);
      return state.messages.some((m) => m.healthPort);
    }, `${command} readiness`);
    const health = state.messages.find((m) => m.healthPort);
    assert.equal((await fetch(`http://127.0.0.1:${health.healthPort}/healthz`)).status, 200);
    return state.messages.find((m) => m.ready === command);
  };
  state.stop = async (signal = "SIGTERM") => {
    child.kill(signal);
    const result = await Promise.race([
      state.exited,
      delay(15000, undefined, { ref: false }).then(() => {
        throw new Error("Shutdown did not drain");
      }),
    ]);
    if (signal === "SIGTERM") assert.equal(result.code, 0);
    else assert.equal(result.signal, signal);
    return result;
  };
  return state;
}
try {
  const candidate = JSON.parse(await readFile("candidate.json", "utf8"));
  for (const [file, hash] of Object.entries(candidate.checksums))
    assert.equal(digest(await readFile(file)), hash, "Candidate tarball changed");
  const password = randomUUID();
  await exec("docker", [
    "run",
    "-d",
    "--name",
    container,
    "-e",
    "POSTGRES_USER=example",
    "-e",
    `POSTGRES_PASSWORD=${password}`,
    "-e",
    "POSTGRES_DB=open_qa_example",
    "-p",
    "127.0.0.1::5432",
    "postgres:17-alpine",
  ]);
  const { stdout } = await exec("docker", ["port", container, "5432/tcp"]);
  const port = Number(stdout.trim().split(":").at(-1));
  const databaseUrl = `postgresql://example:${password}@127.0.0.1:${port}/open_qa_example?sslmode=disable`;
  await initialize(root, databaseUrl, 0);
  db = new QaDatabase(databaseUrl);
  await until(async () => {
    try {
      await db.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }, "PostgreSQL");
  for (let pass = 0; pass < 2; pass++) {
    const migration = launch("migrate");
    assert.equal((await migration.exited).code, 0, "Packaged migrations must apply and rerun");
  }
  const ledger = (
    await db.pool.query("SELECT count(*)::int AS count FROM qa_migrations.__drizzle_migrations")
  ).rows[0].count;
  assert.ok(ledger > 0);
  assert.equal(
    (await db.pool.query("SELECT count(*)::int AS count FROM qa.worker_slots")).rows[0].count,
    8
  );
  let api = launch("api");
  let address = `http://127.0.0.1:${(await api.ready()).port}`;
  const tokens = JSON.parse(await readFile(path.join(root, "tokens.json"), "utf8"));
  const headers = {
    "CF-Access-JWT-Assertion": tokens.operator,
    "Content-Type": "application/json",
    "X-QA-Request": "1",
  };
  const request = (route, options = {}) =>
    fetch(`${address}/projects/${project}${route}`, { headers, ...options });
  assert.equal((await fetch(`${address}/projects/${project}/batches`)).status, 401);
  assert.equal(
    (
      await request("/batches", {
        headers: { ...headers, "CF-Access-JWT-Assertion": tokens.operator + "x" },
      })
    ).status,
    401
  );
  assert.equal((await fetch(`${address}/projects/other/batches`, { headers })).status, 403);
  assert.equal(
    (
      await request("/batches", {
        method: "POST",
        headers: { ...headers, "CF-Access-JWT-Assertion": tokens.reader },
        body: "{}",
      })
    ).status,
    403
  );
  assert.equal(
    (
      await request("/batches", {
        method: "POST",
        headers: { ...headers, "X-QA-Request": "0" },
        body: "{}",
      })
    ).status,
    403
  );
  assert.equal((await request("/credentials")).status, 403);
  assert.equal(
    (
      await request("/batches", {
        headers: { ...headers, "CF-Access-JWT-Assertion": tokens.reader },
      })
    ).status,
    200
  );
  async function submit(flow = "hello") {
    const response = await request("/batches", {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        flows: [flow],
        target: "local",
        runtime: "claude-code",
        modelAccess: "personal",
        commit: revision,
        retries: 0,
      }),
    });
    assert.equal(response.status, 200);
    const batch = await response.json();
    return (
      await db.pool.query("SELECT id FROM qa.runs WHERE project_id=$1 AND batch_id=$2", [
        project,
        batch.id,
      ])
    ).rows[0].id;
  }
  async function finished(id, verdict) {
    await until(async () => {
      const response = await request(`/runs/${id}`);
      assert.equal(response.status, 200);
      const run = await response.json();
      if (!run.result) return false;
      const job = (
        await db.pool.query("SELECT state,cleaned_at FROM qa.jobs WHERE run_id=$1", [id])
      ).rows[0];
      if (job.state !== "done" || !job.cleaned_at) return false;
      assert.equal(run.result.verdict, verdict, JSON.stringify(run.result));
      return true;
    }, `run ${verdict}`);
  }
  const first = await submit();
  assert.equal(
    (await db.pool.query("SELECT state FROM qa.jobs WHERE run_id=$1", [first])).rows[0].state,
    "queued"
  );
  let worker = launch("worker");
  await worker.ready();
  await finished(first, "passed");
  assert.equal(await (await request(`/runs/${first}/artifacts/report.txt`)).text(), report);
  const events = await (await request(`/runs/${first}/events`)).json();
  assert.ok(events.events.length > 0);
  const cancel = await submit("slow");
  await until(
    async () =>
      (await db.pool.query("SELECT state FROM qa.jobs WHERE run_id=$1", [cancel])).rows[0].state ===
      "running",
    "running cancellation"
  );
  assert.equal((await request(`/runs/${cancel}/cancel`, { method: "POST" })).status, 200);
  await finished(cancel, "canceled");
  const draining = await submit("slow");
  await until(
    async () =>
      (await db.pool.query("SELECT state FROM qa.jobs WHERE run_id=$1", [draining])).rows[0]
        .state === "running",
    "draining run"
  );
  await worker.stop();
  await finished(draining, "passed");
  const queuedCancel = await submit();
  assert.equal((await request(`/runs/${queuedCancel}/cancel`, { method: "POST" })).status, 200);
  const queued = await submit();
  await api.stop();
  api = launch("api");
  address = `http://127.0.0.1:${(await api.ready()).port}`;
  assert.equal(await (await request(`/runs/${first}/artifacts/report.txt`)).text(), report);
  worker = launch("worker");
  const owner = (await worker.ready()).owner;
  await finished(queuedCancel, "canceled");
  await finished(queued, "passed");
  const crashed = await submit("slow");
  await until(
    async () =>
      (await db.pool.query("SELECT state FROM qa.jobs WHERE run_id=$1", [crashed])).rows[0]
        .state === "running",
    "crash run"
  );
  await worker.stop("SIGKILL");
  await db.pool.query(
    "UPDATE qa.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE run_id=$1",
    [crashed]
  );
  worker = launch("worker");
  await worker.ready();
  await until(
    async () =>
      (await db.pool.query("SELECT state FROM qa.jobs WHERE run_id=$1", [crashed])).rows[0]
        .state === "lost",
    "quarantine before confirmed recovery"
  );
  assert.equal(
    (
      await db.pool.query(
        "SELECT job_id FROM qa.worker_slots WHERE job_id=(SELECT id FROM qa.jobs WHERE run_id=$1)",
        [crashed]
      )
    ).rowCount,
    1,
    "Expired ownership must retain capacity until recovery is confirmed"
  );
  await mkdir(path.join(root, "confirmed-stopped"), { mode: 0o700 });
  await writeFile(path.join(root, "confirmed-stopped", digest(owner)), owner, { mode: 0o600 });
  await until(
    async () =>
      !(
        await db.pool.query(
          "SELECT job_id FROM qa.worker_slots WHERE job_id=(SELECT id FROM qa.jobs WHERE run_id=$1)",
          [crashed]
        )
      ).rowCount,
    "confirmed crash recovery"
  );
  const afterCrash = await submit();
  await finished(afterCrash, "passed");
  await worker.stop();
  await api.stop();
  const migrated = launch("migrate");
  assert.equal((await migrated.exited).code, 0);
  assert.equal(
    (await db.pool.query("SELECT count(*)::int AS count FROM qa_migrations.__drizzle_migrations"))
      .rows[0].count,
    ledger
  );
  const objects = new DiskObjects(path.join(root, "objects"));
  const key = "immutable-fixture";
  await Promise.all([
    objects.putImmutable(key, Buffer.from("same")),
    objects.putImmutable(key, Buffer.from("same")),
  ]);
  await assert.rejects(() => objects.putImmutable(key, Buffer.from("different")));
  console.log(
    "PASS: packed migrations, signed access, queue → fake worker → disk artifact → read API, cancellation, graceful drain, API/worker restart, fenced crash recovery, immutable objects"
  );
} finally {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all([...children].map((child) => once(child, "exit")));
  await db?.close();
  await exec("docker", ["rm", "-f", "-v", container]);
  await rm(root, { recursive: true, force: true });
}
