import { Buffer } from "node:buffer";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { compile, parseFlow } from "@corvo/qa-engine";
import { FakeExecutor, FakeStage, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { createJobExecution, PgJobQueue, startQaWorker } from "@corvo/qa/worker";
import { digest } from "./objects.mjs";
import { project } from "./config.mjs";

export const revision = "a".repeat(40);
export const report = "Synthetic self-hosted run completed.\n";

export function fakeWorker(db, objects, root) {
  const queue = new PgJobQueue(db, [project]);
  const execute = createJobExecution({
    queue,
    objects,
    resolveResource: async () => {
      throw new Error("Synthetic runs have no resource accounts");
    },
    credentials: () => ({ resolve: async () => ({ mode: "inherit-login" }) }),
    prepare: async (job) => {
      if (
        !["hello", "slow"].includes(job.flow) ||
        job.target !== "local" ||
        job.request.runtime !== "claude-code"
      )
        throw new Error("Only the fixed synthetic flow, target and runtime are supported");
      // The consumer owns recording policy; initialize it under the current job fence.
      await db.transaction(async (client) => {
        const owned = await client.query(
          `SELECT id FROM qa.jobs WHERE project_id=$1 AND id=$2 AND run_id=$3
           AND owner=$4 AND epoch=$5 AND state='running'
           AND lease_until>clock_timestamp() FOR UPDATE`,
          [job.projectId, job.jobId, job.runId, job.owner, job.epoch]
        );
        if (owned.rowCount !== 1) throw new Error("Synthetic worker ownership lost");
        await client.query(
          `UPDATE qa.runs SET metadata=jsonb_set(COALESCE(metadata,'{}'),'{recordKeep}','"all"')
           WHERE project_id=$1 AND id=$2`,
          [job.projectId, job.runId]
        );
      });
      const runtime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
      const stage = new FakeStage(undefined, [{ passed: true, evidence: {} }]);
      const start = runtime.start.bind(runtime);
      runtime.start = async (options, signal) => {
        if (job.flow === "slow") await delay(3000, undefined, { signal });
        return start(options, signal);
      };
      return {
        plan: compile(
          parseFlow({
            key: job.flow,
            name: "Synthetic heading",
            tier: "T2",
            story: "Read a synthetic heading",
            record: [],
            actors: { visitor: { views: ["web"] } },
            views: { web: { surface: "web" } },
            steps: [
              { id: "read", do: "Read heading", expect: [{ "web.visible": { text: "Hello" } }] },
            ],
          })
        ),
        verifyRevision: async () => revision,
        options: {
          root: path.join(root, "runs", job.runId),
          target: { url: "https://app.example.test" },
          brief: { qaMd: "Synthetic example", personas: {} },
          placement: "local-host",
          executor: new FakeExecutor(),
          connectStage: () => stage,
          runtime,
          reviewer: {
            evaluate: async (evidence) => ({
              status: "completed",
              reason: "Synthetic checks",
              findings: [],
              checks: evidence.steps.flatMap(({ evidence: step }) =>
                ["do", "evidence", "wait", "scope", "other"].map((item) => ({
                  item,
                  actor: step.actor,
                  step: step.step,
                  status: "pass",
                  reason: "Synthetic check",
                  eventSeqs: [],
                  shots: [],
                }))
              ),
            }),
          },
          replay: "off",
          replayCache: {
            latest: async () => undefined,
            history: async () => [],
            append: async () => {
              throw new Error("Replay is disabled");
            },
          },
          hooks: { run: async () => {} },
        },
      };
    },
    publish: async (job, _root, redactor, catalog) => {
      const data = Buffer.from(report);
      if (redactor.contains(report)) throw new Error("Synthetic report failed secret scan");
      const sha256 = digest(data);
      const objectKey = `open-qa-runs/${project}/${job.batchId}/${job.runId}/${sha256}/report.txt`;
      await catalog.recordScan(job.runId, {
        status: "passed",
        files: { "report.txt": sha256 },
        findings: [],
      });
      await objects.putImmutable(objectKey, data);
      await catalog.commit(job.runId, [
        { path: "report.txt", contentType: "text/plain", bytes: data.length, objectKey, sha256 },
      ]);
    },
  });
  return startQaWorker({
    queue,
    execute,
    concurrency: 1,
    heartbeatMs: 100,
    pollMs: 50,
    // A trusted operator writes this witness only after confirming the old process exited; real executors also require provider revocation.
    stopAndRevoke: async (job) => {
      if (
        (await readFile(path.join(root, "confirmed-stopped", digest(job.owner)), "utf8")) !==
        job.owner
      )
        throw new Error("Old worker termination is unconfirmed");
    },
    prune: async () => {},
  });
}
