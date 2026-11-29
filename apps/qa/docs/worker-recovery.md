# Worker capacity and manual recovery

These procedures use the QA database selected by the operator. They do not connect
to E2B or revoke provider credentials automatically. Use the local Docker database
for practice; production recovery requires the deployment operator's evidence.

## Inspect capacity

Run these queries with the QA database's normal SQL client. They need only SELECT.
The first query covers all projects because the eight slots are shared:

```sql
SELECT count(*) AS total,
       count(*) FILTER (WHERE s.job_id IS NULL) AS free,
       count(*) FILTER (WHERE s.job_id IS NOT NULL) AS occupied,
       count(*) FILTER (WHERE j.state IN ('lost','done') AND j.cleaned_at IS NULL) AS quarantined,
       count(*) FILTER (WHERE j.state IN ('claimed','running','cancel-requested')
                         AND j.lease_until <= clock_timestamp()) AS expired_awaiting_scan
FROM qa.worker_slots s
LEFT JOIN qa.jobs j ON j.project_id=s.project_id AND j.id=s.job_id;
```

`total` must be 8. `free=0` means no new job can claim capacity. `quarantined=8`
means cleanup is blocking the whole queue; adding workers does not add capacity.
An expired active job moves into quarantine on the next healthy expiry scan.

For the affected project, substitute its ID in this parameterized query (`$1`):

```sql
SELECT s.id AS slot, j.project_id, j.id AS job_id, j.run_id, j.owner, j.epoch,
       j.state, j.lease_until, j.cleaned_at, r.verdict, r.reason
FROM qa.worker_slots s
JOIN qa.jobs j ON j.project_id=s.project_id AND j.id=s.job_id
JOIN qa.runs r ON r.project_id=j.project_id AND r.id=j.run_id
WHERE j.project_id=$1
ORDER BY s.id;
```

Record the project/job/run/owner/epoch before recovery. Inspect quarantined account
leases separately; a run can occupy a slot without borrowing an account:

```sql
SELECT project_id, run_id, count(*) AS quarantined_accounts
FROM qa.leases WHERE state='quarantined'
GROUP BY project_id, run_id;
```

These are operator queries, not an application API. No slot-count alert is installed
by the worker. A deployment monitor can poll the first query and alert when quarantine
is nonzero or free capacity stays zero while jobs are queued. Repeated
`QA worker cleanup unconfirmed; resources remain quarantined` messages indicate that
the recovery callback cannot prove cleanup; they do not tell you how many slots remain.

## Recover one job manually

1. Pause submission and stop/drain the project's worker processes, including automatic
   recovery loops. Stop any old worker process that could resume. This prevents a
   human confirmation from racing another recovery or immediately starting a retry.
2. Record the affected project, job, run, owner and epoch using the queries above.
   Match provider metadata to the same project/run/batch. Revoke the old process's
   ability to create or renew stages, reconcile all in-flight creates, and terminate
   every stage belonging to the run. Confirm termination with the provider, not merely
   a kill acknowledgement or an empty list. Record the evidence and operator in the
   incident/change record. If any of these facts is unknown, stop here; keep quarantine.
3. For a still-active job, wait for its DB-clock lease to expire. The script below calls
   `expire()` before selecting the job. A current active job is refused. Do not shorten
   the lease or change owner/epoch by hand.
4. Save the following script as `apps/qa/.orch/manual-recover.ts` in the deployed code
   checkout. It uses the existing `PgJobQueue.recover` API and requires a human to type
   the exact job identity after inspecting the evidence. It is a manual attestation,
   not automated verification of the provider. Never pipe an automatic answer into it.
   An installed, trusted `stopAndRevoke` adapter can replace the interactive callback.

```ts
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { QaDatabase } from "@corvo/qa/postgres";
import { PgJobQueue, type JobToken } from "@corvo/qa/worker";

const [projectId, jobId] = process.argv.slice(2);
if (!projectId || !jobId || !process.env.QA_DATABASE_URL)
  throw new Error("Provide project, job and QA_DATABASE_URL");
const db = new QaDatabase(process.env.QA_DATABASE_URL);
const input = createInterface({ input: stdin, output: stdout });
try {
  const queue = new PgJobQueue(db, [projectId]);
  await queue.expire();
  const { rows } = await db.pool.query<JobToken>(
    `SELECT project_id AS "projectId", id AS "jobId", run_id AS "runId", owner, epoch
     FROM qa.jobs WHERE project_id=$1 AND id=$2 AND state IN ('lost','done')
     AND cleaned_at IS NULL AND owner IS NOT NULL`,
    [projectId, jobId]
  );
  const job = rows[0];
  if (!job) throw new Error("Job is active, already recovered, or outside this scope");
  console.log({ projectId, jobId, runId: job.runId, owner: job.owner, epoch: job.epoch });
  await queue.recover(job, async (current) => {
    if (
      current.projectId !== job.projectId ||
      current.jobId !== job.jobId ||
      current.runId !== job.runId ||
      current.owner !== job.owner ||
      BigInt(current.epoch) <= BigInt(job.epoch)
    )
      throw new Error("Recovery identity changed");
    const confirmation = `stopped ${projectId}/${jobId}/${job.runId}/${job.owner}`;
    const answer = await input.question(
      `After verifying process revocation, settled creates and stage termination, type '${confirmation}': `
    );
    if (answer !== confirmation) throw new Error("Cleanup not confirmed");
  });
  console.log("Recovery committed; inspect capacity and retry before restarting workers");
} finally {
  input.close();
  await db.close();
}
```

With `QA_DATABASE_URL` supplied through the normal operator environment (do not put a
password in shell history), run from the repository root:

```bash
pnpm --filter @corvo/qa exec tsx .orch/manual-recover.ts PROJECT_ID JOB_ID
```

5. Re-run the capacity query. The job's `cleaned_at` must be set, its slot freed, and
   its quarantined account leases released. Recovery performs these changes in one
   transaction after rechecking its new epoch. A failed/error first attempt with
   `retries=1` can now have **one new queued retry**; canceled work and `retries=0` do
   not retry. Inspect `qa.jobs WHERE project_id=$1 AND retry_of=$2` with the old run ID.
6. If the script fails, query again before repeating. A lost commit reply may mean the
   job was already recovered. A stale recovery token requires fresh evidence and a
   fresh query; never force it through. If state remains quarantined, repeat only after
   confirming cleanup again. Resume workers with fresh owner IDs, then resume submission.

Do not delete slot rows, clear `job_id`, edit `cleaned_at`, release account claims with
ad-hoc SQL, or repair a bad queued job by changing its creator. Those operations bypass
ownership/retry checks. Invalid queued jobs finish as `error` with
`invalid-job-identity` or `invalid-job-request`, consume no slot, and do not retry;
fix the submission source and submit a new authenticated batch instead.
