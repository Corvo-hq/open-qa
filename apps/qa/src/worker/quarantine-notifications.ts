import { createHash } from "node:crypto";
import { QaDatabase } from "../db/database";
import type { ResultTransports } from "../result-notifier";

function label(value: string, fallback: string): string {
  const ordinary = /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,95}$/.test(value);
  const credential =
    /(?:^|[ ._-])(?:sk|gh[pousr]|github_pat|xox[baprs]|bearer|token|secret|password)(?:[ ._-]|$)|(?:^|[ ._-])(?:AKIA|ASIA)[A-Z0-9]{16}(?=$|[ ._-])|(?:^| )eyJ[A-Za-z0-9_-]+\.|[A-Za-z0-9_-]{32}/i.test(
      value
    );
  const address = /(?:^|[ ._-])www\./i.test(value);
  return ordinary && !credential && !address ? value : fallback;
}

/** Durable entry notices share the result pipeline's Discord transport and worker drain. */
export async function drainQuarantineNotifications(
  db: QaDatabase,
  options: {
    projects: readonly string[];
    transports: (projectId: string) => ResultTransports;
    onError?: (message: string) => void;
  }
) {
  const pending = await db.pool.query<{ project_id: string; flow: string; generation: number }>(
    `SELECT project_id,flow,generation FROM qa.quarantine_notifications
     WHERE project_id=ANY($1::text[]) AND completed_at IS NULL AND abandoned_at IS NULL
     AND available_at<=clock_timestamp() ORDER BY available_at LIMIT 100`,
    [options.projects]
  );
  let failed = false;
  for (const row of pending.rows) {
    let failure: { attempts: number; abandoned: boolean } | undefined;
    const delivered = await db.transaction(async (client) => {
      const key = [row.project_id, row.flow, row.generation];
      const locked = await client.query<{ owner: string | null; run_id: string }>(
        `SELECT owner,run_id FROM qa.quarantine_notifications WHERE project_id=$1 AND flow=$2 AND generation=$3
         AND completed_at IS NULL AND abandoned_at IS NULL AND available_at<=clock_timestamp() FOR UPDATE SKIP LOCKED`,
        key
      );
      if (!locked.rows[0]) return true;
      const entry = locked.rows[0];
      const run = /^(?:run_)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry.run_id)
        ? entry.run_id
        : "run";
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          options.transports(row.project_id).discord.send(
            {
              content: `QA flow quarantined: ${label(row.flow, "flow")}\nOwner: ${label(entry.owner ?? "unassigned", "owner")}\nFlaky execution threshold reached. Runs continue without blocking or result notifications. Run: ${run}\nUse --repeat to check for automatic release.`,
              allowedMentions: { parse: [] },
            },
            controller.signal
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error("QA quarantine delivery timed out"));
            }, 5000);
          }),
        ]);
        await client.query(
          "UPDATE qa.quarantine_notifications SET completed_at=clock_timestamp() WHERE project_id=$1 AND flow=$2 AND generation=$3",
          key
        );
        return true;
      } catch {
        const result = await client.query<{ attempts: number; abandoned: boolean }>(
          `UPDATE qa.quarantine_notifications SET attempts=attempts+1,
          abandoned_at=CASE WHEN attempts+1>=5 THEN clock_timestamp() ELSE NULL END,
          available_at=clock_timestamp()+interval '1 minute'*power(2,attempts)
          WHERE project_id=$1 AND flow=$2 AND generation=$3
          RETURNING attempts,abandoned_at IS NOT NULL AS abandoned`,
          key
        );
        failure = result.rows[0];
        return false;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    });
    if (!delivered) {
      failed = true;
      if (failure) {
        const prefix = failure.abandoned
          ? "QA_QUARANTINE_DELIVERY_ABANDONED"
          : "QA_QUARANTINE_DELIVERY_RETRY";
        const project = /^[a-z][a-z0-9-]{0,63}$/.test(row.project_id)
          ? row.project_id
          : createHash("sha256").update(row.project_id).digest("hex");
        const message = `${prefix} project=${project} flow=${createHash("sha256").update(row.flow).digest("hex")} generation=${row.generation} attempt=${failure.attempts}${failure.abandoned ? "" : ` retryDelaySeconds=${60 * 2 ** (failure.attempts - 1)}`}`;
        try {
          (options.onError ?? console.error)(message);
        } catch {
          // Logging failures must not prevent other due entries from being attempted.
        }
      }
    }
  }
  if (failed) throw new Error("QA quarantine entry delivery failed");
}
