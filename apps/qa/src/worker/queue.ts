import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  classifyFailure,
  loadClassificationRegistry,
  quarantinePolicySchema,
  type ClassificationRegistry,
} from "@corvo/qa-engine";
import {
  readResultTrace,
  verdictSchema,
  readClassification,
  batchDtoSchema,
  submitBatchSchema,
  type SubmitBatch,
  type BatchDto,
  type ResultTrace,
  type Verdict,
} from "@corvo/qa-engine/protocol";
import { QaDatabase, publicId } from "../db/database";
import { PgFlowStatus } from "../db/flow-status";
import { failureCategorySchema } from "@corvo/qa-engine/protocol";
import { savePgClassificationInTransaction } from "../adapters/pg-classification-store";
import { buildResultTrace } from "../result-trace";

export const JOB_LEASE_MS = 120_000;
export interface JobToken {
  projectId: string;
  jobId: string;
  runId: string;
  owner: string;
  epoch: string;
}
export interface JobClaim extends JobToken {
  flow: string;
  batchId: string;
  createdBy: string;
  trigger: BatchDto["trigger"];
  commit: string | null;
  target: string | null;
  retryOf: string | null;
  request: SubmitBatch;
}
export interface JobOutcome {
  verdict: Verdict;
  cleanupConfirmed: boolean;
  verifiedRevision?: string | null;
  infrastructureFailure?: boolean;
}
type JobRow = {
  project_id: string;
  id: string;
  run_id: string;
  owner: string;
  epoch: string;
  state: string;
  attempts: number;
  retry_of: string | null;
  cleaned_at: Date | null;
};
const token = (row: JobRow): JobToken => ({
  projectId: row.project_id,
  jobId: row.id,
  runId: row.run_id,
  owner: row.owner,
  epoch: row.epoch,
});
const values = (job: JobToken) => [job.projectId, job.jobId, job.owner, job.epoch, job.runId];
export async function lockJob(client: PoolClient, job: JobToken) {
  await client.query(
    "SELECT id FROM qa.jobs WHERE project_id=$1 AND id=$2 FOR UPDATE",
    values(job).slice(0, 2)
  );
  const result = await client.query<JobRow>(
    `SELECT * FROM qa.jobs WHERE project_id=$1 AND id=$2 AND owner=$3 AND epoch=$4 AND run_id=$5
    AND state IN ('claimed','running','cancel-requested') AND lease_until>clock_timestamp()`,
    values(job)
  );
  if (!result.rows[0]) throw new Error("Stale job owner or epoch");
  return result.rows[0];
}
export class PgJobQueue {
  private readonly classificationNotifications = new Map<
    string,
    { job: JobToken; notify: (runIds: string[]) => Promise<void> }
  >();
  private readonly completingNotifications = new Map<string, number>();
  deferClassificationNotification(job: JobToken, notify: (runIds: string[]) => Promise<void>) {
    this.scoped(job);
    this.classificationNotifications.set(JSON.stringify([job.projectId, job.runId]), {
      job,
      notify,
    });
  }
  private async notifyCompletion(
    job: JobToken,
    completion: { runIds: string[]; quarantined: boolean } | undefined
  ) {
    if (!completion) return;
    const key = JSON.stringify([job.projectId, job.runId]);
    const notify = this.classificationNotifications.get(key)?.notify;
    this.classificationNotifications.delete(key);
    if (!completion.quarantined && completion.runIds.length && notify) {
      try {
        await notify(completion.runIds);
      } catch {
        try {
          console.warn("QA classification notification failed");
        } catch {
          /* A logging sink cannot turn a committed completion into a retry. */
        }
      }
    }
  }
  private async complete(
    job: JobToken,
    action: () => Promise<{ runIds: string[]; quarantined: boolean } | undefined>
  ) {
    const key = JSON.stringify([job.projectId, job.runId]);
    this.completingNotifications.set(key, (this.completingNotifications.get(key) ?? 0) + 1);
    try {
      await this.notifyCompletion(job, await action());
    } finally {
      const remaining = this.completingNotifications.get(key)! - 1;
      if (remaining) this.completingNotifications.set(key, remaining);
      else this.completingNotifications.delete(key);
    }
  }
  private async pruneClassificationNotifications() {
    const pending = [...this.classificationNotifications.entries()];
    if (!pending.length) return;
    const { rows } = await this.db.pool.query<{ project_id: string; run_id: string }>(
      `SELECT j.project_id,j.run_id FROM qa.jobs j
       JOIN jsonb_to_recordset($1::jsonb) AS p(project_id text,run_id text)
       ON j.project_id=p.project_id AND j.run_id=p.run_id WHERE j.cleaned_at IS NULL`,
      [
        JSON.stringify(
          pending.map(([, { job }]) => ({ project_id: job.projectId, run_id: job.runId }))
        ),
      ]
    );
    const retained = new Set(rows.map((row) => JSON.stringify([row.project_id, row.run_id])));
    for (const [key, entry] of pending)
      if (
        !retained.has(key) &&
        !this.completingNotifications.has(key) &&
        this.classificationNotifications.get(key) === entry
      )
        this.classificationNotifications.delete(key);
  }
  constructor(
    readonly db: QaDatabase,
    readonly projects: readonly string[],
    private readonly classificationRegistry: ClassificationRegistry = loadClassificationRegistry()
  ) {
    z.array(publicId).min(1).parse(projects);
    for (const project of projects) this.classificationScope(project);
  }
  classificationScope(project: string) {
    if (!this.projects.includes(project)) throw new Error("Unknown worker project");
    return this.classificationRegistry.forProject(project);
  }
  private scoped(job: JobToken) {
    if (!this.projects.includes(job.projectId)) throw new Error("Unknown worker project");
  }
  async claim(
    owner: string,
    concurrency: number,
    signal?: AbortSignal
  ): Promise<JobClaim | undefined> {
    publicId.parse(owner);
    z.number().int().min(1).max(8).parse(concurrency);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        return await this.db.transaction(async (client) => {
          await client.query("SET LOCAL lock_timeout='250ms'");
          const locked = await client.query<{ ok: boolean }>(
            "SELECT pg_try_advisory_xact_lock(hashtextextended($1,1042)) AS ok",
            [owner]
          );
          if (!locked.rows[0]!.ok) return undefined;
          const count = await client.query<{ count: number }>(
            "SELECT count(*)::int AS count FROM qa.worker_slots s JOIN qa.jobs j ON j.project_id=s.project_id AND j.id=s.job_id WHERE j.owner=$1",
            [owner]
          );
          if (count.rows[0]!.count >= concurrency) return undefined;
          const slot = await client.query<{ id: number }>(
            "SELECT id FROM qa.worker_slots WHERE job_id IS NULL ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1"
          );
          if (!slot.rows[0]) return undefined;
          // Bound each transaction; a later poll resumes after a batch of invalid jobs.
          for (let scanned = 0; scanned < 100; scanned++) {
            signal?.throwIfAborted();
            const selected = await client.query<JobRow>(
              `SELECT * FROM qa.jobs WHERE project_id=ANY($1::text[]) AND state='queued' AND available_at<=clock_timestamp() ORDER BY available_at,project_id,id FOR UPDATE SKIP LOCKED LIMIT 1`,
              [this.projects]
            );
            const row = selected.rows[0];
            if (!row) return undefined;
            const details = await client.query<{
              flow: string;
              batch_id: string;
              created_by: string;
              trigger: BatchDto["trigger"];
              commit: string | null;
              target: string | null;
              request: unknown;
            }>(
              `SELECT r.flow,r.batch_id,b.created_by,b.trigger,COALESCE(previous_run.metadata->>'workerTargetRevision',previous.verified_revision,b.commit) AS commit,b.target,s.response->'request' AS request FROM qa.runs r JOIN qa.batches b ON b.project_id=r.project_id AND b.id=r.batch_id JOIN qa.server_submissions s ON s.project_id=b.project_id AND s.batch_id=b.id LEFT JOIN qa.jobs previous ON previous.project_id=r.project_id AND previous.run_id=$3 LEFT JOIN qa.runs previous_run ON previous_run.project_id=previous.project_id AND previous_run.id=previous.run_id WHERE r.project_id=$1 AND r.id=$2`,
              [row.project_id, row.run_id, row.retry_of]
            );
            const detail = details.rows[0];
            const identityValid =
              detail &&
              publicId.safeParse(detail.created_by).success &&
              batchDtoSchema.shape.trigger.safeParse(detail.trigger).success;
            const request = submitBatchSchema.safeParse(detail?.request);
            const reason = !identityValid
              ? "invalid-job-identity"
              : !request.success
                ? "invalid-job-request"
                : undefined;
            if (reason) {
              // No stage or account was allocated. Keep evidence, but never retry invalid input.
              await client.query(
                "UPDATE qa.jobs SET state='done',cleaned_at=clock_timestamp() WHERE project_id=$1 AND id=$2",
                [row.project_id, row.id]
              );
              await client.query(
                "UPDATE qa.runs SET verdict='error',reason=$3,phase='finished',finished_at=extract(epoch FROM clock_timestamp())*1000 WHERE project_id=$1 AND id=$2",
                [row.project_id, row.run_id, reason]
              );
              continue;
            }
            if (!detail || !request.success) throw new Error("Invalid queued job");
            const updated = await client.query<JobRow>(
              `UPDATE qa.jobs SET owner=$3,epoch=nextval('qa.jobs_epoch_seq'),state='claimed',lease_until=clock_timestamp()+interval '2 minutes' WHERE project_id=$1 AND id=$2 RETURNING *`,
              [row.project_id, row.id, owner]
            );
            await client.query("UPDATE qa.worker_slots SET project_id=$2,job_id=$3 WHERE id=$1", [
              slot.rows[0].id,
              row.project_id,
              row.id,
            ]);
            signal?.throwIfAborted();
            return {
              ...token(updated.rows[0]!),
              flow: detail.flow,
              batchId: detail.batch_id,
              createdBy: detail.created_by,
              trigger: detail.trigger,
              commit: detail.commit,
              target: detail.target,
              retryOf: row.retry_of,
              request: request.data,
            };
          }
          signal?.throwIfAborted();
          return undefined;
        });
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (!["55P03", "40P01", "40001"].includes(String(code)) || attempt >= 2) throw error;
        await delay(25 * 2 ** attempt, undefined, { signal });
      }
    }
  }
  async recordRevision(job: JobToken, revision: string) {
    this.scoped(job);
    z.string()
      .regex(/^[a-f0-9]{40,64}$/)
      .parse(revision);
    await this.db.transaction(async (client) => {
      await lockJob(client, job);
      await client.query("UPDATE qa.jobs SET verified_revision=$3 WHERE project_id=$1 AND id=$2", [
        job.projectId,
        job.jobId,
        revision,
      ]);
      await client.query(
        "UPDATE qa.runs SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{workerTargetRevision}',to_jsonb($3::text)) WHERE project_id=$1 AND id=$2",
        [job.projectId, job.runId, revision]
      );
    });
  }
  async recordPreparedTrace(job: JobToken, trace: ResultTrace) {
    this.scoped(job);
    await this.db.transaction(async (client) => {
      await lockJob(client, job);
      await client.query(
        "UPDATE qa.runs SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{resultTrace}',$3::jsonb) WHERE project_id=$1 AND id=$2 AND phase='queued' AND verdict IS NULL",
        [job.projectId, job.runId, JSON.stringify(trace)]
      );
    });
  }
  async start(job: JobToken) {
    this.scoped(job);
    return this.db.transaction(async (client) => {
      const row = await lockJob(client, job);
      if (row.state === "cancel-requested") return false;
      if (row.state !== "claimed") throw new Error("Job already started");
      await client.query("UPDATE qa.jobs SET state='running' WHERE project_id=$1 AND id=$2", [
        job.projectId,
        job.jobId,
      ]);
      return true;
    });
  }
  async heartbeat(job: JobToken) {
    this.scoped(job);
    return this.db.transaction(async (client) => {
      const row = await lockJob(client, job);
      await client.query(
        "UPDATE qa.jobs SET lease_until=clock_timestamp()+interval '2 minutes' WHERE project_id=$1 AND id=$2",
        [job.projectId, job.jobId]
      );
      return { cancelled: row.state === "cancel-requested" };
    });
  }
  async finish(job: JobToken, outcome: JobOutcome) {
    this.scoped(job);
    verdictSchema.parse(outcome.verdict);
    if (outcome.verifiedRevision != null)
      z.string()
        .regex(/^[a-f0-9]{40,64}$/)
        .parse(outcome.verifiedRevision);
    await this.complete(job, () =>
      this.db.transaction(async (client) => {
        const row = await lockJob(client, job);
        const verdict = row.state === "cancel-requested" ? "canceled" : outcome.verdict;
        await client.query(
          `UPDATE qa.runs SET verdict=$3,phase='finished',finished_at=extract(epoch FROM clock_timestamp())*1000 WHERE project_id=$1 AND id=$2`,
          [job.projectId, job.runId, verdict]
        );
        await client.query(
          `UPDATE qa.jobs SET state='done',verified_revision=CASE WHEN $5 THEN $3 ELSE verified_revision END,infrastructure_failure=$4 WHERE project_id=$1 AND id=$2`,
          [
            job.projectId,
            job.jobId,
            outcome.verifiedRevision ?? null,
            outcome.infrastructureFailure ? 1 : 0,
            outcome.verifiedRevision !== undefined,
          ]
        );
        if (outcome.cleanupConfirmed) return this.releaseLocked(client, job);
        else await this.quarantine(client, job);
      })
    );
  }
  async release(job: JobToken) {
    this.scoped(job);
    await this.complete(job, () =>
      this.db.transaction(async (client) => {
        await client.query("SELECT id FROM qa.jobs WHERE project_id=$1 AND id=$2 FOR UPDATE", [
          job.projectId,
          job.jobId,
        ]);
        const { rows } = await client.query<JobRow>(
          "SELECT * FROM qa.jobs WHERE project_id=$1 AND id=$2 AND owner=$3 AND epoch=$4 AND run_id=$5 AND state='done' AND cleaned_at IS NOT NULL",
          values(job)
        );
        if (!rows[0]) throw new Error("Stale job owner or epoch; cleanup confirmation required");
        return this.releaseLocked(client, job);
      })
    );
  }
  async expire() {
    return this.db.transaction(async (client) => {
      const { rows } = await client.query<JobRow>(
        `SELECT * FROM qa.jobs WHERE project_id=ANY($1::text[]) AND state IN ('claimed','running','cancel-requested') AND lease_until<=clock_timestamp() ORDER BY lease_until FOR UPDATE SKIP LOCKED LIMIT 100`,
        [this.projects]
      );
      for (const row of rows) {
        const job = token(row);
        await client.query(
          "UPDATE qa.jobs SET state='lost',epoch=nextval('qa.jobs_epoch_seq'),infrastructure_failure=1 WHERE project_id=$1 AND id=$2",
          [job.projectId, job.jobId]
        );
        // A lost worker cannot erase a cancel request: the run stays canceled, so
        // recovery does not retry it. Its resources still need recovery either way.
        if (row.state === "cancel-requested")
          await client.query(
            "UPDATE qa.runs SET verdict='canceled',phase='finished',finished_at=extract(epoch FROM clock_timestamp())*1000 WHERE project_id=$1 AND id=$2",
            [job.projectId, job.runId]
          );
        else
          await client.query(
            "UPDATE qa.runs SET verdict='error',reason='worker-lost',phase='finished',finished_at=extract(epoch FROM clock_timestamp())*1000 WHERE project_id=$1 AND id=$2",
            [job.projectId, job.runId]
          );
        await this.quarantine(client, job);
      }
      // A queued cancellation has no stage or resource capability to revoke.
      const canceled = await client.query<JobRow>(
        "UPDATE qa.jobs SET state='done',cleaned_at=clock_timestamp() WHERE project_id=ANY($1::text[]) AND state='cancel-requested' AND owner IS NULL RETURNING *",
        [this.projects]
      );
      for (const row of canceled.rows)
        await client.query(
          "UPDATE qa.runs SET verdict='canceled',phase='finished',finished_at=extract(epoch FROM clock_timestamp())*1000 WHERE project_id=$1 AND id=$2",
          [row.project_id, row.run_id]
        );
      return rows.length;
    });
  }
  async pendingCleanup(): Promise<JobToken[]> {
    await this.pruneClassificationNotifications();
    const { rows } = await this.db.pool.query<JobRow>(
      "SELECT * FROM qa.jobs WHERE project_id=ANY($1::text[]) AND state IN ('lost','done') AND cleaned_at IS NULL ORDER BY available_at LIMIT 100",
      [this.projects]
    );
    return rows.map(token);
  }
  async recover(job: JobToken, stopAndRevoke: (job: JobToken) => Promise<void>) {
    this.scoped(job);
    await this.complete(job, async () => {
      const recovery = await this.db.pool.query<JobRow>(
        `UPDATE qa.jobs SET epoch=nextval('qa.jobs_epoch_seq') WHERE project_id=$1 AND id=$2 AND owner=$3 AND epoch=$4 AND run_id=$5 AND state IN ('lost','done') AND cleaned_at IS NULL RETURNING *`,
        values(job)
      );
      if (!recovery.rows[0]) throw new Error("Stale job recovery token");
      const current = token(recovery.rows[0]);
      // Callback must stop/revoke ALL old capabilities, including in-flight creates. A list miss is not proof.
      await stopAndRevoke(current);
      const completion = await this.db.transaction(async (client) => {
        await client.query("SELECT id FROM qa.jobs WHERE project_id=$1 AND id=$2 FOR UPDATE", [
          job.projectId,
          job.jobId,
        ]);
        const check = await client.query(
          "SELECT id FROM qa.jobs WHERE project_id=$1 AND id=$2 AND owner=$3 AND epoch=$4 AND run_id=$5 AND state IN ('lost','done') AND cleaned_at IS NULL",
          values(current)
        );
        if (!check.rowCount) throw new Error("Stale job recovery token");
        await client.query(
          "DELETE FROM qa.lease_claims WHERE project_id=$1 AND lease_id IN (SELECT id FROM qa.leases WHERE project_id=$1 AND run_id=$2 AND state='quarantined')",
          [job.projectId, job.runId]
        );
        await client.query(
          "UPDATE qa.leases SET state='released' WHERE project_id=$1 AND run_id=$2 AND state='quarantined'",
          [job.projectId, job.runId]
        );
        return this.releaseLocked(client, current);
      });
      return completion;
    });
  }
  private async quarantine(client: PoolClient, job: JobToken) {
    await client.query(
      "UPDATE qa.leases SET state='quarantined',epoch=nextval('qa.leases_epoch_seq') WHERE project_id=$1 AND run_id=$2 AND state='active'",
      [job.projectId, job.runId]
    );
  }
  private async releaseLocked(client: PoolClient, job: JobToken) {
    const outstanding = await client.query(
      "SELECT id FROM qa.leases WHERE project_id=$1 AND run_id=$2 AND state<>'released' LIMIT 1",
      [job.projectId, job.runId]
    );
    if (outstanding.rowCount) throw new Error("Job resources still require confirmed cleanup");
    await client.query(
      "UPDATE qa.jobs SET cleaned_at=clock_timestamp() WHERE project_id=$1 AND id=$2",
      [job.projectId, job.jobId]
    );
    await client.query(
      "UPDATE qa.worker_slots SET project_id=NULL,job_id=NULL WHERE project_id=$1 AND job_id=$2",
      [job.projectId, job.jobId]
    );
    const { rows } = await client.query<{
      attempts: number;
      retry_of: string | null;
      verdict: string;
      verified_revision: string | null;
      flow: string;
      batch_id: string;
      request: SubmitBatch;
      prior_trace: unknown;
    }>(
      `SELECT j.attempts,j.retry_of,j.verified_revision,r.verdict,r.flow,r.batch_id,
        s.response->'request' AS request,r.metadata->'resultTrace' AS prior_trace
        FROM qa.jobs j JOIN qa.runs r ON r.project_id=j.project_id AND r.id=j.run_id
        JOIN qa.server_submissions s ON s.project_id=r.project_id AND s.batch_id=r.batch_id
        WHERE j.project_id=$1 AND j.id=$2`,
      [job.projectId, job.jobId]
    );
    const row = rows[0]!;
    if (
      row.attempts === 0 &&
      row.request?.retries !== 0 &&
      ["failed", "error"].includes(row.verdict)
    ) {
      const existing = await client.query(
        "SELECT id FROM qa.jobs WHERE project_id=$1 AND retry_of=$2",
        [job.projectId, job.runId]
      );
      if (!existing.rowCount) {
        const id = randomUUID();
        const request = row.request;
        const prior = readResultTrace(row.prior_trace);
        const trace =
          prior.status === "recorded" &&
          prior.trace.projectId === job.projectId &&
          prior.trace.attemptId === job.runId
            ? prior.trace
            : undefined;
        const resultTrace = buildResultTrace({
          projectId: job.projectId,
          flow: row.flow,
          plan: trace,
          attemptId: id,
          started: false,
          retryOf: job.runId,
          batchId: row.batch_id,
          target: request?.target,
          commit: request?.commit,
          context: request?.runContext,
          parameters: { runtime: request?.runtime, modelAccess: request?.modelAccess },
        });
        await client.query(
          "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,metadata) VALUES($1,$2,$3,$4,extract(epoch FROM clock_timestamp())*1000,$5)",
          [
            job.projectId,
            id,
            row.batch_id,
            row.flow,
            { retryOf: job.runId, attempt: 2, resultTrace },
          ]
        );
        await client.query(
          "INSERT INTO qa.jobs(project_id,id,run_id,attempts,retry_of) VALUES($1,$2,$3,1,$4)",
          [job.projectId, randomUUID(), id, job.runId]
        );
      }
      return { runIds: [], quarantined: true }; // The retry's completion will notify using the final classifications.
    }
    let verifiedRetryPassed = false;
    if (row.retry_of && row.verdict === "passed" && row.verified_revision) {
      const original = await client.query<{ infrastructure_failure: number }>(
        "SELECT infrastructure_failure FROM qa.jobs WHERE project_id=$1 AND run_id=$2 AND verified_revision=$3",
        [job.projectId, row.retry_of, row.verified_revision]
      );
      if (original.rows[0]) {
        verifiedRetryPassed = true;
        const scope = this.classificationScope(job.projectId);
        const classification = await classifyFailure(
          {
            infrastructureFailure: !!original.rows[0].infrastructure_failure,
            sameVersionRetryPassed: true,
            reviews: [],
            gitDiff: null,
            failure: "",
          },
          {
            classify: async () => {
              throw new Error("Retry classification does not use a model");
            },
          },
          undefined,
          scope
        );
        await savePgClassificationInTransaction(client, scope, row.retry_of, classification, true);
      }
    }
    const final = await client.query<{
      flow: string;
      verdict: Verdict;
      category: unknown;
      classification: unknown;
      owner: string | null;
      trace: unknown;
      quarantine_policy: unknown;
    }>(
      `SELECT r.flow,r.verdict,COALESCE(original.classification,r.classification) AS category,
       COALESCE(original.metadata->'failureClassification',r.metadata->'failureClassification') AS classification,
       r.metadata->>'flowOwner' AS owner, r.metadata->'resultTrace' AS trace,
       r.metadata->'quarantinePolicy' AS quarantine_policy FROM qa.runs r LEFT JOIN qa.runs original
       ON original.project_id=r.project_id AND original.id=$3 WHERE r.project_id=$1 AND r.id=$2`,
      [job.projectId, job.runId, row.retry_of]
    );
    const run = final.rows[0]!;
    const parsed = failureCategorySchema.safeParse(run.category);
    const classification = readClassification(run.classification);
    const trace = readResultTrace(run.trace ?? undefined);
    const policy = quarantinePolicySchema.safeParse(run.quarantine_policy);
    const state = await new PgFlowStatus(this.db, job.projectId).recordInTransaction(client, {
      flow: run.flow,
      executionId: job.runId,
      verdict: run.verdict,
      category: classification ? classification.category : parsed.success ? parsed.data : null,
      flakiness: verifiedRetryPassed ? "observed" : classification?.flakiness,
      owner: run.owner ?? undefined,
      ...(trace.status === "recorded" &&
        trace.trace.caseRevision && { revision: trace.trace.caseRevision }),
      quarantine: {
        ...(policy.success && { policy: policy.data }),
        ...(trace.status === "recorded" && { caseId: trace.trace.caseId }),
        ...(trace.status === "recorded" && trace.trace.target && { target: trace.trace.target }),
      },
    });
    return {
      runIds: row.retry_of ? [row.retry_of, job.runId] : [job.runId],
      quarantined: state.quarantined,
    };
  }
}
