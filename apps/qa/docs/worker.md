# QA job queue and worker

The API commits a batch, queued runs and jobs in one transaction. `@corvo/qa/worker`
consumes those jobs independently of HTTP requests. Studio remains read-only.

## Assembly

Run `pnpm --filter @corvo/qa db:up` and `db:migrate` against a local PostgreSQL
connection first. Migration `0009_job_queue` adds ownership, retry linkage and eight
shared capacity rows. All worker replicas must use the same database. The limit is
eight across projects, plus each worker's configured limit (1–8). Account capacity
and provider quota can reduce useful concurrency further. Each process must use a
unique owner; the default is a random process identity. Do not truncate slot rows.
A stable pod/deployment name alone is not unique across restarts: quarantined jobs
retain their old owner and count against that owner's limit. Use the default or append
a fresh process UUID. A new owner does not bypass the shared eight-slot limit.

The deployment composition root supplies trusted adapters, as with `startQaServer`:

```ts
import {
  PgJobQueue,
  createJobExecution,
  createWorkerPruner,
  startQaWorker,
  installWorkerSignals,
} from "@corvo/qa/worker";

const queue = new PgJobQueue(db, [projectId]);
const execute = createJobExecution({
  queue,
  objects,
  resolveResource,
  credentials,
  prepare,
  publish,
});
const worker = startQaWorker({
  queue,
  execute,
  stopAndRevoke,
  prune: createWorkerPruner(queue, e2bClient),
  concurrency: 8,
  onError: (message) => console.error(message),
});
const detach = installWorkerSignals(worker);
try {
  await worker.done;
} finally {
  detach();
  await db.close();
}
```

The names in this example are injected adapters, not ambient credentials:

- `prepare(job, signal)` loads a trusted flow checkout and target configuration for
  `job.request`, returning a compiled plan, engine options with an explicit executor,
  and `verifyRevision()`. It must enforce the submitted runtime/target and immutable
  source checkout. The worker checks the flow key and observed target revision against
  the batch commit (or the first attempt's verified revision for a retry). Missing or
  mismatched revisions fail before stage provisioning. There is no implicit checkout
  of arbitrary unreviewed branches. Each run needs its own local artifact directory.
  Preparation and credential factories must not provision stages or borrow accounts;
  those effects must use the tracked executor and lease adapters.
- `credentials(identity, redactor)` returns a `CredentialResolver`, normally
  `SecretManagerCredentialResolver`. The worker constructs identity from stored
  `created_by`, trigger and requested model access, and passes one redactor to both
  the engine and publication. Never trust a flow-supplied user ID or fall back to host
  login. Destructure `({ projectId, ...identity }, redactor)` in this factory: use
  projectId to select project adapters, then pass only identity to the resolver's strict
  schema. Cloud credential deployment wiring remains owned by the credential workstream.
  Choose billing from that access too, even for a replay-only attempt that starts no
  actor session: personal Claude subscription runs record no dollars, while personal
  Pi or API-key runs and team runs are metered.
- `objects` persists event chunks; `publish(job, root, redactor, catalog)` scans the complete
  local run artifacts, publishes immutable objects and commits matching scan receipts
  through the GCS adapter. Pass the supplied job-bound `catalog` to `GcsArtifactStore`;
  its recordScan/commit/clear transactions lock the job and verify project/run,
  owner/epoch and DB-clock lease before changing SQL state. Commit checks again after
  external upload; a pre-upload ownership check alone is insufficient. Creating an
  unfenced `PgArtifactCatalog` cannot bypass this: writes to any queued run require a
  job token, while read-only access and legacy runs without jobs remain supported.
  Rejected late uploads can leave private objects for lifecycle cleanup but cannot
  replace published catalog rows or scan receipts. Publication failure preserves
  the execution cleanup result; a stopped stage does not need quarantine solely
  because publication failed. The worker does not claim that an injected publisher has scanned
  anything until it completes.
- `resolveResource` resolves account references through the existing `DbLeasePool`.
  Job ownership is checked in each nonempty allocation, renewal and release transaction.
- `stopAndRevoke(job)` must **confirm** that the old execution can no longer create,
  renew or use stages, including any in-flight provider create, and that its stages
  have stopped. It must throw if that cannot be proven. A single empty list response,
  a kill request acknowledgement or an expired DB lease alone is insufficient. Stop
  the old process/provider capability, reconcile its run metadata with the provider,
  then confirm termination. The callback can be retried and must be idempotent. If no
  trusted recovery adapter is installed yet, use a callback that throws and recover
  manually; never use an empty callback in production.

This package supplies the worker loop and engine boundary; it does not provision
cloud services, credentials, IAM, or a production deployment bootstrap. Tests use a
real disposable PostgreSQL container and fake stage/model/object adapters.

## Ownership and failure behavior

Claim locks one free slot and the oldest eligible unlocked job in one transaction,
with a worker-owner advisory lock for per-worker capacity. `SKIP LOCKED` lets other
jobs proceed while an older row is locked; the older row becomes eligible again
when unlocked. Ordering is global across allowed projects, with no round-robin or
per-project reserved share. A project with a large older backlog can delay another
project until capacity becomes available; there is no maximum waiting-time guarantee.
No strict fairness is promised for a permanently locked row. Lock
waits are capped at 250 ms and retried at most three times for lock/deadlock/serialization
errors. Cancellation is checked before commit. A commit reply lost to the network
may leave a claim until expiry; the worker never assumes it is safe to reexecute it.

Before claiming, stored creator/trigger and request are validated. Missing/invalid
identity or submission details finish the job as `done` and run as `error` with
`invalid-job-identity`; invalid requests use `invalid-job-request`. These jobs have
`cleaned_at` set without allocating a slot, never retry automatically, and remain as
evidence. The same transaction continues to the next job, scanning at most 100 invalid
rows per poll. DB/network/lock errors still roll back and are not input failures.
Repair the submission source and submit a new authenticated batch.

Claims have owner, monotonically increasing epoch and a two-minute lease based on
PostgreSQL time. Heartbeats run every 15 seconds. Heartbeat and writes first lock the
job, then check the current DB clock, so a lock wait cannot revive an expired owner.
Run writes and account leases use the same job fence. A heartbeat error aborts local
execution immediately; the worker stops writing results. Other workers scan expiry
every second. Under a healthy DB, marking is due at 120 seconds plus one scan interval
and transaction scheduling; measure this separately from safe resource reuse. Even
a single transient heartbeat error takes this path: reconnecting does not resume
that run or let the old worker publish a successful result. Users see it remain
active until expiry, then `error` / `worker-lost`; capacity stays quarantined until
recovery, which can enqueue one retry according to the original retries setting.

Expired jobs become `lost`; their runs become `error` with reason `worker-lost`,
except a job whose cancellation was already requested: its run becomes `canceled`
and recovery does not retry it.
Account leases become quarantined and their epochs advance. Slots and account claims
remain occupied until recovery succeeds. A failed cleanup keeps quarantine; every
recovery attempt receives a new epoch, so a delayed older callback cannot release
resources. Ordinary completion also requires stage disposal before releasing accounts.
The engine's early release requests are deferred by the worker until disposal finishes.
Late or failed provisioning and pending account acquisition cannot confirm cleanup.
Disposal tracking preserves the executor's original handle identity, including its
prototype and identity-keyed state; E2B connectStage and remote artifact downloads
must use that same handle.

`createJobExecution` throws `JobExecutionError` with a typed `outcome` when preparation,
engine execution, final event persistence or publication fails. It confirms stage
stoppage and releases deferred accounts before reporting `cleanupConfirmed: true`;
the worker then finishes as error (or canceled if cancellation was requested) and
frees the slot. Once engine execution starts, the worker requires the conductor's
synchronous `onCleanup(runId, confirmed)` acknowledgement. It arrives after all cleanup
actions (including sessions and teardown) settle, before final cache/event/result I/O.
A failed acknowledgement or no acknowledgement keeps quarantine; a stopped stage alone
is not proof that sessions or teardown stopped. The worker owns this callback, and
`prepare.options` cannot replace it. A later write failure cannot erase the result:
successful cleanup still allows release, but session/teardown failure combined with
final I/O failure retains both slot and account claims. Failed/uncertain provisioning,
unfinished acquisitions, failed disposal or unconfirmed account release also keep
quarantine. A custom execute adapter must provide
the same evidence before throwing `JobExecutionError`; an arbitrary exception has no
cleanup proof and is quarantined for `stopAndRevoke`. Heartbeat ownership loss always
takes precedence over either outcome: only a new recovery epoch may release capacity.

For slot counts, symptoms and a runnable manual recovery procedure, see
[worker-recovery.md](worker-recovery.md). No automatic capacity alert is installed.

Expiry scanning, recovery and orphan pruning run independently, so a slow cleanup
cannot block detection. `createWorkerPruner` connects the existing E2B prune helper
to PostgreSQL completion state, scoped by project/run/batch, every ten minutes
(and at startup). Pruning alone never releases a quarantined slot or account.

## Retries and shutdown

A cleaned failed/error attempt creates at most one new run and job in the same batch.
`request.retries=0` disables this. Only integer 0 or 1 is accepted; other values
are rejected by the submission schema, and omitted retries defaults to 1. The retry receives fresh run/stage/account leases;
`retry_of` has a unique index, so repeated release/reconciliation cannot duplicate it.
Canceled work is never automatically retried. Queued cancellation is completed without
allocating resources; claimed/running cancellation is observed on start or heartbeat.

The retry uses the first attempt's verified revision. Only a passing retry with matching
verified revisions can change the original classification to `flaky`, using the shared
`classifyFailure` rules. Infrastructure failures retain `env` precedence and human
labels are preserved. A changed or unknown target revision never proves flakiness.
Trusted preparation may inject a classification notifier and owners. The queue
defers per-run notices until final retry classification and quarantine decisions
commit; active flows retain their routes, while quarantined flows are suppressed.
These callbacks are best-effort and held in memory, including same-process cleanup
recovery. Another worker can finish cleanup while the origin is still alive and
lose the origin's classification notice: trusted notifier assembly is instance-local.
On the next successful cleanup scan (normally every second), the origin releases
callbacks for cleaned/deleted jobs while protecting local completion in progress;
unconfirmed jobs retain their callbacks for same-instance recovery. No durable
classification outbox/routing reconstruction is added. Durable quarantine entry
receipts are separate and are unaffected.
External application effects may already have happened before a failure. Submit uses
the API's persistent idempotency key; retry bookkeeping is atomic and deduplicated.
Provider operations require run-scoped lookup and compensation after uncertain replies.
This is not an exactly-once guarantee for external effects.

SIGTERM stops new polling and drains already committed claims, including a claim whose
commit races the signal. Heartbeats continue while active runs finish. `worker.stop()`
returns that same drain promise; a forced kill instead uses expiry/recovery. Set GKE
`terminationGracePeriodSeconds` longer than the largest configured run budget plus
cleanup/publication allowance; do not close the DB before `worker.done` settles.

## Local verification

```bash
pnpm --filter @corvo/qa test src/worker --maxWorkers=2
pnpm --filter @corvo/qa test:postgres
```

Worker tests require Docker PostgreSQL and fail explicitly when it is unavailable.
They use independent pools/connections for competition, eight shared slots, row locks,
rollback, cancellation, old epochs, account quarantine, retry classification and shutdown.
No staging, E2B, GCP, GCS or Secret Manager calls are made. Real-cloud acceptance is
listed in [infra.md](../examples/self-hosted/README.md).

## Batch completion notifications

Optionally inject `notifyResults: () => results.drain()` using `PgResultNotifications`.
The maintenance loop polls independently of execution and waits for in-flight delivery
on shutdown. Register verified trigger context after batch submission, apply migration
0010, 0011 and 0012, then inject project-bound transports/public links. Failed channels
back off and abandon after five recorded failures; new-flow uses per-flow receipts
with independent budgets and five-second deadlines. Each success commits immediately
and retries skip it, even if another flow is abandoned. Parent new-flow receipts are
aggregates; use the child/parent recovery SQL in the notification guide. Stop old
notification workers before applying 0011/0012 or 0017. Old and new workers cannot run
together. Before rolling back to a worker that predates 0017, disable generic routes,
stop newer workers and event producers, and run the
[rollback SQL](result-notifications.md#roll-back-after-migration-0017) to abandon
pending `event-*` receipts. Keep 0017 applied and generic routes disabled on the older
version.
No destination comes from the public submit body, and no network client is created by default. See
[result notifications](result-notifications.md) for completion/retry semantics,
app-owned PR marker updates and operator acceptance.

For deployed modules and worker preparation, see [deployment providers](providers.md).
