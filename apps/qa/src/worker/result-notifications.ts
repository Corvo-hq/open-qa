import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import type { BatchSummary } from "@corvo/qa-engine";
import { verdictSchema } from "@corvo/qa-engine/protocol";
import { QaDatabase, publicId } from "../db/database";
import { drainQuarantineNotifications } from "./quarantine-notifications";
import {
  resultChannels,
  resultContextSchema,
  resultNotifiers,
  type ResultChannel,
  type ResultContext,
  type ResultTransports,
} from "../result-notifier";

export interface ResultNotificationOptions {
  projects: readonly string[];
  transports: (projectId: string) => ResultTransports;
  onError?: (message: string) => void;
  presentation: (
    projectId: string,
    batchId: string,
    runIds: readonly string[]
  ) => Promise<{
    publicOrigins: readonly string[];
    runs: Readonly<Record<string, { reportUrl?: string; replayUrl?: string }>>;
  }>;
}
type Pending = { project_id: string; batch_id: string; channel: ResultChannel; source: string };
type DeliveryFailure = { attempts: number; abandoned: boolean; flow?: string };
// Keep this cap aligned with the persisted attempts constraint (migration 0011).
export const RESULT_DELIVERY_MAX_ATTEMPTS = 5;
export const RESULT_DELIVERY_INITIAL_BACKOFF_SECONDS = 15 * 60;
// Scheduled delay before the fifth attempt: 15 + 30 + 60 + 120 minutes.
export const RESULT_DELIVERY_RETRY_WINDOW_SECONDS =
  RESULT_DELIVERY_INITIAL_BACKOFF_SECONDS * (2 ** (RESULT_DELIVERY_MAX_ATTEMPTS - 1) - 1);
const terminal = `EXISTS (SELECT 1 FROM qa.runs r WHERE r.project_id=n.project_id AND r.batch_id=n.batch_id)
  AND NOT EXISTS (
    SELECT 1 FROM qa.runs r LEFT JOIN qa.jobs j ON j.project_id=r.project_id AND j.run_id=r.id
    WHERE r.project_id=n.project_id AND r.batch_id=n.batch_id
    AND (r.verdict IS NULL OR j.id IS NULL OR j.state NOT IN ('done','lost') OR j.cleaned_at IS NULL)
  )`;

export class PgResultNotifications {
  constructor(
    private readonly db: QaDatabase,
    private readonly options: ResultNotificationOptions
  ) {
    if (!z.array(publicId).min(1).safeParse(options.projects).success)
      throw new Error("Invalid result notification projects");
  }
  // Only trusted trigger assembly calls this; it is deliberately absent from the public submission API.
  async enqueue(projectId: string, batchId: string, context: ResultContext): Promise<void> {
    try {
      if (!this.options.projects.includes(projectId)) throw new Error("Unknown project");
      publicId.parse(batchId);
      context = resultContextSchema.parse(context);
      await this.db.transaction(async (client) => {
        const batch = await client.query<{ commit: string | null; target: string | null }>(
          "SELECT commit,target FROM qa.batches WHERE project_id=$1 AND id=$2 FOR UPDATE",
          [projectId, batchId]
        );
        if (
          !batch.rows[0] ||
          (batch.rows[0].commit && batch.rows[0].commit !== context.commit) ||
          (batch.rows[0].target && batch.rows[0].target !== context.target)
        )
          throw new Error("Batch context mismatch");
        const mismatch = await client.query(
          "SELECT channel FROM qa.result_notifications WHERE project_id=$1 AND batch_id=$2 AND context<>$3::jsonb",
          [projectId, batchId, context]
        );
        if (mismatch.rowCount) throw new Error("Result context already registered");
        for (const channel of resultChannels(context))
          await client.query(
            "INSERT INTO qa.result_notifications(project_id,batch_id,channel,context) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
            [projectId, batchId, channel, context]
          );
      });
    } catch {
      throw new Error("QA result registration failed");
    }
  }
  private async notifyRuns(
    row: Pending,
    context: ResultContext,
    runs: { id: string; flow: string; verdict: unknown; error_reason: "budget" | null }[],
    quarantined = 0
  ) {
    if (!runs.length && row.channel !== "commit") return;
    const presentation = await this.options.presentation(
      row.project_id,
      row.batch_id,
      runs.map((run) => run.id)
    );
    const summary: BatchSummary = {
      batchId: row.batch_id,
      quarantined,
      runs: runs.map((run) => ({
        runId: run.id,
        verdict: verdictSchema.parse(run.verdict),
        ...(run.error_reason === "budget" && { errorReason: "budget" as const }),
        reportUrl: presentation.runs[run.id]?.reportUrl,
      })),
    };
    const notifier = resultNotifiers(
      row.project_id,
      { ...context, checkContext: context.checkContext ?? "open-qa/smoke" },
      this.options.transports(row.project_id),
      {
        publicOrigins: presentation.publicOrigins,
        details: Object.fromEntries(
          runs.map((run) => [
            run.id,
            { flow: run.flow, replayUrl: presentation.runs[run.id]?.replayUrl },
          ])
        ),
      }
    )[row.channel];
    if (!notifier) throw new Error("Notification channel mismatch");
    await notifier.notify(summary);
  }
  private async summarizeFlows(client: PoolClient, row: Pending) {
    await client.query(
      `UPDATE qa.result_notifications n SET
       completed_at=CASE WHEN s.complete THEN clock_timestamp() ELSE NULL END,
       abandoned_at=CASE WHEN s.settled AND NOT s.complete THEN clock_timestamp() ELSE NULL END,
       attempts=s.attempts, available_at=COALESCE(s.available_at,clock_timestamp())
       FROM (SELECT bool_and(completed_at IS NOT NULL) AS complete,
         bool_and(completed_at IS NOT NULL OR abandoned_at IS NOT NULL) AS settled,
         max(attempts) AS attempts,
         min(available_at) FILTER (WHERE completed_at IS NULL AND abandoned_at IS NULL) AS available_at
         FROM qa.result_notification_flows WHERE project_id=$1 AND batch_id=$2 HAVING count(*)>0) s
       WHERE n.project_id=$1 AND n.batch_id=$2 AND n.channel='pr'`,
      [row.project_id, row.batch_id]
    );
  }
  private async drainNewFlows(row: Pending): Promise<DeliveryFailure[]> {
    const key = [row.project_id, row.batch_id];
    const flows = await this.db.transaction(async (client) => {
      const parent = await client.query(
        `SELECT 1 FROM qa.result_notifications n WHERE n.project_id=$1 AND n.batch_id=$2 AND n.channel='pr'
         AND n.completed_at IS NULL AND n.abandoned_at IS NULL AND n.available_at<=clock_timestamp()
         AND ${terminal} FOR UPDATE SKIP LOCKED`,
        key
      );
      if (!parent.rowCount) return [];
      await client.query(
        `INSERT INTO qa.result_notification_flows(project_id,batch_id,flow)
         SELECT DISTINCT r.project_id,r.batch_id,r.flow FROM qa.runs r WHERE r.project_id=$1 AND r.batch_id=$2
         AND NOT EXISTS (SELECT 1 FROM qa.jobs j WHERE j.project_id=r.project_id AND j.retry_of=r.id)
         ON CONFLICT DO NOTHING`,
        key
      );
      const due = await client.query<{ flow: string }>(
        `SELECT flow FROM qa.result_notification_flows WHERE project_id=$1 AND batch_id=$2
         AND completed_at IS NULL AND abandoned_at IS NULL AND attempts<${RESULT_DELIVERY_MAX_ATTEMPTS}
         AND available_at<=clock_timestamp() ORDER BY flow`,
        key
      );
      await this.summarizeFlows(client, row);
      return due.rows;
    });
    const failures: DeliveryFailure[] = [];
    for (const { flow } of flows) {
      // Commit each success before attempting another flow: a later failure must not erase it.
      const failure = await this.db.transaction(async (client) => {
        const parent = await client.query<{ context: unknown }>(
          `SELECT n.context FROM qa.result_notifications n WHERE n.project_id=$1 AND n.batch_id=$2 AND n.channel='pr'
           AND n.completed_at IS NULL AND n.abandoned_at IS NULL AND ${terminal} FOR UPDATE SKIP LOCKED`,
          key
        );
        if (!parent.rowCount) return;
        const context = resultContextSchema.parse(parent.rows[0]!.context);
        if (context.source !== "new-flow") throw new Error("Notification source mismatch");
        const flowKey = [...key, flow];
        const receipt = await client.query(
          `SELECT 1 FROM qa.result_notification_flows WHERE project_id=$1 AND batch_id=$2 AND flow=$3
           AND completed_at IS NULL AND abandoned_at IS NULL AND attempts<${RESULT_DELIVERY_MAX_ATTEMPTS}
           AND available_at<=clock_timestamp() FOR UPDATE`,
          flowKey
        );
        if (!receipt.rowCount) return;
        const lock = await client.query<{ ok: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1,1045)) AS ok",
          [
            JSON.stringify([
              row.project_id,
              context.repository,
              context.pullRequest,
              context.source,
            ]),
          ]
        );
        if (!lock.rows[0]!.ok) return;
        const newer = await client.query(
          `SELECT 1 FROM qa.result_notification_flows f
           JOIN qa.result_notifications n ON n.project_id=f.project_id AND n.batch_id=f.batch_id AND n.channel=f.channel
           JOIN qa.batches b ON b.project_id=f.project_id AND b.id=f.batch_id
           JOIN qa.batches current ON current.project_id=$1 AND current.id=$2
           WHERE f.project_id=$1 AND f.flow=$3 AND f.completed_at IS NOT NULL
           AND n.context->>'source'='new-flow' AND n.context->>'repository'=$4 AND n.context->>'pullRequest'=$5
           AND (b.created_at,b.id)>(current.created_at,current.id) LIMIT 1`,
          [...flowKey, context.repository, String(context.pullRequest)]
        );
        let failure: DeliveryFailure | undefined;
        if (newer.rowCount) {
          await client.query(
            "UPDATE qa.result_notification_flows SET outcome='superseded',completed_at=clock_timestamp() WHERE project_id=$1 AND batch_id=$2 AND flow=$3",
            flowKey
          );
        } else {
          try {
            const runs = await client.query<{
              id: string;
              flow: string;
              verdict: unknown;
              quarantined: number;
              error_reason: "budget" | null;
            }>(
              `SELECT r.id,r.flow,r.verdict,r.error_reason,
               COALESCE(f.quarantined,CASE WHEN fs.status='quarantined' THEN 1 ELSE 0 END) AS quarantined
               FROM qa.runs r
               LEFT JOIN qa.flow_results f ON f.project_id=r.project_id AND f.execution_id=r.id
               LEFT JOIN qa.flow_statuses fs ON fs.project_id=r.project_id AND fs.flow=r.flow
               WHERE r.project_id=$1 AND r.batch_id=$2 AND r.flow=$3
               AND NOT EXISTS (SELECT 1 FROM qa.jobs j WHERE j.project_id=r.project_id AND j.retry_of=r.id)
               ORDER BY r.started_at,r.id`,
              flowKey
            );
            if (!runs.rowCount) throw new Error("Missing notification flow");
            const active = runs.rows.filter((run) => !run.quarantined);
            await this.notifyRuns(row, context, active);
            await client.query(
              "UPDATE qa.result_notification_flows SET outcome=$4,completed_at=clock_timestamp() WHERE project_id=$1 AND batch_id=$2 AND flow=$3",
              [...flowKey, active.length ? "delivered" : "superseded"]
            );
          } catch {
            const result = await client.query<DeliveryFailure>(
              `UPDATE qa.result_notification_flows SET attempts=attempts+1,
               abandoned_at=CASE WHEN attempts+1>=${RESULT_DELIVERY_MAX_ATTEMPTS} THEN clock_timestamp() ELSE NULL END,
               available_at=clock_timestamp()+interval '1 second'*${RESULT_DELIVERY_INITIAL_BACKOFF_SECONDS}*power(2,attempts)
               WHERE project_id=$1 AND batch_id=$2 AND flow=$3 RETURNING attempts,abandoned_at IS NOT NULL AS abandoned`,
              flowKey
            );
            failure = { ...result.rows[0]!, flow };
          }
        }
        await this.summarizeFlows(client, row);
        return failure;
      });
      if (failure) {
        failures.push(failure);
        this.reportFailure(row, failure);
      }
    }
    return failures;
  }
  private reportFailure(row: Pending, failure: DeliveryFailure) {
    const batch = publicId.safeParse(row.batch_id);
    const project = publicId.safeParse(row.project_id);
    const flow =
      failure.flow === undefined
        ? ""
        : ` flow_hash=${createHash("sha256").update(failure.flow).digest("hex")}`;
    const fields = `project_id=${project.success ? project.data : "invalid"} batch=${batch.success ? batch.data : "invalid"} channel=${row.channel}${flow} attempt=${failure.attempts}`;
    const message = failure.abandoned
      ? `QA_RESULT_DELIVERY_ABANDONED ${fields}`
      : `QA result delivery failed: ${fields} retry-in=${RESULT_DELIVERY_INITIAL_BACKOFF_SECONDS * 2 ** (failure.attempts - 1)}s`;
    try {
      (this.options.onError ?? console.error)(message);
    } catch {
      // A broken logging sink must not block other receipts or expose its error.
    }
  }
  async drain(): Promise<void> {
    try {
      const pending = await this.db.pool.query<Pending>(
        `SELECT n.project_id,n.batch_id,n.channel,n.context->>'source' AS source FROM qa.result_notifications n
        JOIN qa.batches b ON b.project_id=n.project_id AND b.id=n.batch_id
        WHERE n.project_id=ANY($1::text[]) AND n.completed_at IS NULL AND n.abandoned_at IS NULL AND (n.context->>'source'='new-flow' OR n.attempts<${RESULT_DELIVERY_MAX_ATTEMPTS})
        AND n.available_at<=clock_timestamp() AND ${terminal}
        ORDER BY b.created_at DESC,b.id DESC,n.channel LIMIT 100`,
        [this.options.projects]
      );
      let failed = false;
      for (const row of pending.rows) {
        if (row.source === "new-flow") {
          if ((await this.drainNewFlows(row)).length) failed = true;
          continue;
        }
        let failure: DeliveryFailure | undefined;
        const ok = await this.db.transaction(async (client) => {
          const key = [row.project_id, row.batch_id, row.channel];
          const locked = await client.query<{ context: unknown }>(
            `SELECT n.context FROM qa.result_notifications n WHERE n.project_id=$1 AND n.batch_id=$2 AND n.channel=$3
            AND n.completed_at IS NULL AND n.abandoned_at IS NULL AND n.attempts<${RESULT_DELIVERY_MAX_ATTEMPTS}
            AND n.available_at<=clock_timestamp() AND ${terminal} FOR UPDATE SKIP LOCKED`,
            key
          );
          if (!locked.rows[0]) return true;
          const context = resultContextSchema.parse(locked.rows[0].context);
          if (context.source === "pr-label") {
            const lock = await client.query<{ ok: boolean }>(
              "SELECT pg_try_advisory_xact_lock(hashtextextended($1,1045)) AS ok",
              [
                JSON.stringify([
                  row.project_id,
                  context.repository,
                  context.pullRequest,
                  context.source,
                ]),
              ]
            );
            if (!lock.rows[0]!.ok) return true;
            const newer = await client.query<{ flow: string }>(
              `SELECT DISTINCT r.flow FROM qa.result_notifications n JOIN qa.batches b ON b.project_id=n.project_id AND b.id=n.batch_id
              JOIN qa.batches current ON current.project_id=$1 AND current.id=$2
              JOIN qa.runs r ON r.project_id=n.project_id AND r.batch_id=n.batch_id
              WHERE n.project_id=$1 AND n.channel='pr' AND n.completed_at IS NOT NULL
              AND n.context->>'repository'=$3 AND n.context->>'pullRequest'=$4
              AND n.context->>'source'=$5
              AND (b.created_at,b.id)>(current.created_at,current.id)
              AND NOT EXISTS (SELECT 1 FROM qa.jobs j WHERE j.project_id=r.project_id AND j.retry_of=r.id)`,
              [
                row.project_id,
                row.batch_id,
                context.repository,
                String(context.pullRequest),
                context.source,
              ]
            );
            if (context.source === "pr-label" && newer.rowCount) {
              await client.query(
                "UPDATE qa.result_notifications SET completed_at=clock_timestamp() WHERE project_id=$1 AND batch_id=$2 AND channel=$3",
                key
              );
              return true;
            }
          }
          try {
            // Only the final attempt contributes to the batch verdict; queued retries block the whole batch above.
            const runs = await client.query<{
              id: string;
              flow: string;
              verdict: unknown;
              quarantined: number;
              error_reason: "budget" | null;
            }>(
              `SELECT r.id,r.flow,r.verdict,r.error_reason,COALESCE(f.quarantined,CASE WHEN fs.status='quarantined' THEN 1 ELSE 0 END) AS quarantined FROM qa.runs r
              LEFT JOIN qa.flow_results f ON f.project_id=r.project_id AND f.execution_id=r.id
              LEFT JOIN qa.flow_statuses fs ON fs.project_id=r.project_id AND fs.flow=r.flow
              WHERE r.project_id=$1 AND r.batch_id=$2
              AND NOT EXISTS (SELECT 1 FROM qa.jobs j WHERE j.project_id=r.project_id AND j.retry_of=r.id)
              ORDER BY r.started_at,r.id`,
              [row.project_id, row.batch_id]
            );
            await this.notifyRuns(
              row,
              context,
              runs.rows.filter((run) => !run.quarantined),
              runs.rows.filter((run) => run.quarantined).length
            );
            await client.query(
              "UPDATE qa.result_notifications SET completed_at=clock_timestamp() WHERE project_id=$1 AND batch_id=$2 AND channel=$3",
              key
            );
            return true;
          } catch {
            const result = await client.query<DeliveryFailure>(
              `UPDATE qa.result_notifications SET attempts=attempts+1,
              abandoned_at=CASE WHEN attempts+1>=${RESULT_DELIVERY_MAX_ATTEMPTS} THEN clock_timestamp() ELSE NULL END,
              available_at=clock_timestamp()+interval '1 second'*${RESULT_DELIVERY_INITIAL_BACKOFF_SECONDS}*power(2,attempts)
              WHERE project_id=$1 AND batch_id=$2 AND channel=$3
              RETURNING attempts,abandoned_at IS NOT NULL AS abandoned`,
              key
            );
            failure = result.rows[0];
            return false;
          }
        });
        if (!ok) {
          failed = true;
          if (failure) this.reportFailure(row, failure);
        }
      }
      await drainQuarantineNotifications(this.db, this.options);
      if (failed) throw new Error("QA result delivery failed");
    } catch {
      throw new Error("QA result delivery failed");
    }
  }
}
