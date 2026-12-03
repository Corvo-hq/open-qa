# Batch result notifications

> Framework reads neutral names only. Convert old consumer data before upgrading; see the [cutover contract](open-qa-compatibility.md).

`@corvo/qa/worker` exports three `Notifier` adapters and `PgResultNotifications`.
Configure the GitHub, Discord and webhook transports in the trusted worker composition root. The worker starts without any configured transports. Tests use fake transports and disposable local PostgreSQL.

| Trusted source | Delivery                                                    |
| -------------- | ----------------------------------------------------------- |
| `staging`      | Commit status `open-qa/smoke` and Discord #qa               |
| `pr-label`     | One app-owned PR comment, updated across batches            |
| `nightly`      | Discord summary                                             |
| `new-flow`     | One confirmation comment per flow, with report/replay links |
| `remote`       | No proactive delivery; use CLI wait/watch                   |

Enqueue persists the parsed context unchanged in `qa.result_notifications.context`,
without adding a default `checkContext`. Only delivery applies `open-qa/smoke` when
`checkContext` is absent, including for old queued notifications. This is a behavior
change for old queued notifications too. A consumer requiring another name must
explicitly set `checkContext` before registration; the stored name survives restarts
and delivery retries. Drain old queues before cutover; branch protection belongs to
the consumer and is not modified by this migration.

The status is informational: do not add it to required checks. Passed final attempts
produce success; failed attempts produce failure; error, canceled, inconclusive or
empty batches cannot produce success. A nonempty batch whose final runs are all
quarantined instead completes successfully with zero blocking flows and no PR/Discord
result; mixed batches include only active runs. Existing status and summary text also
counts excluded executions, such as `0 blocking flows, 0 failed, 0 errors; 1 quarantined`,
without creating notices for silent results. Retry chains contribute their final attempt
once. Failed and error totals are counted separately: an error-only run produces
status `error` with description `1 flow, 0 failed, 1 error`. Inconclusive/canceled
totals remain separate. Free-form
run reasons, model text and internal run IDs are not copied into messages; inspect
the report for step-level diagnostics. Failed runs come first in Discord's bounded
2,000-character summary; omitted flows are counted. Discord mentions are disabled.

## Assembly and trusted registration

Apply additive migrations `0010_result_notifications.sql` and
`0011_result_notification_retries.sql` and `0012_result_notification_flows.sql` before enabling
delivery. Stop old notification maintenance **before applying 0011 or 0012**, then
restart all notification workers on the new code;
old workers do not honor abandonment or per-flow success receipts. Do not mix
old/new delivery workers, even though 0012 only adds a table and backfills it.
Grant the runtime SELECT/INSERT/UPDATE on `qa.result_notifications` and
`qa.result_notification_flows`, and SELECT on
batches/runs/jobs. There are no new environment variables. Existing deployments
without `notifyResults` remain unchanged.

```ts
import {
  PgResultNotifications,
  startQaWorker,
  createGitHubResultTransport,
  createDiscordResultTransport,
} from "@corvo/qa/worker";

const trustedTransport = {
  github: createGitHubResultTransport({
    appId: qaAppId,
    repositories: ["example/product"],
    installationToken: getQaInstallationToken,
    http: fetch,
  }),
  discord: createDiscordResultTransport({ webhook: qaWebhook, http: fetch }),
};

const results = new PgResultNotifications(db, {
  projects: [projectId],
  transports: () => trustedTransport,
  onError: (message) => console.error(message),
  presentation: async (projectId, batchId, runIds) => ({
    publicOrigins: ["https://reports.example.org"],
    runs: await publishedPublicLinks(projectId, batchId, runIds),
  }),
});

// After trusted trigger assembly has persisted the batch, retry registration
// with the same context until acknowledged. Do not expose this to request bodies.
await results.enqueue(projectId, batchId, {
  source: "pr-label",
  repository: "example/product",
  pullRequest: 123,
  commit: verifiedCommit,
  target: "staging",
});

const worker = startQaWorker({
  ...workerOptions,
  notifyResults: () => results.drain(),
});
```

The example's `qaAppId`, `getQaInstallationToken`, `qaWebhook`,
`publishedPublicLinks`, `verifiedCommit` and worker options come from trusted operator
assembly. For multiple projects, return each project's own transport bindings. The server's current batch trigger vocabulary
(`developer`, `pr-label`, `schedule`) does not contain verified PR/repository metadata
or distinguish staging/new-flow runs. Therefore public `/batches` requests cannot
register a destination. The authenticated trigger bootstrap must map verified events
to `ResultContext` and call `enqueue`; registration checks project scope and any
persisted batch commit/target. Repeated identical registrations are idempotent;
conflicting context is refused. A crash between submission and registration requires
the trigger to retry registration; unregistered batches never send notifications.

The GitHub transport is bound to the dedicated QA App installation, not a personal
PAT. `createGitHubResultTransport` implements status creation, paginated issue-comment
listing, creation and update against the fixed api.github.com origin. It checks its
repository allowlist before obtaining an installation token and reads `appId` from
GitHub's `performed_via_github_app.id`, never comment text or a login. Comment reads
request 100 per page and reject responses over 2 MiB; a full page requires the next
page, even when it ultimately returns empty. Search up to 100 pages for each project/source/flow-specific marker;
an incomplete/invalid pagination search fails instead of creating a duplicate.
The Discord transport is bound to the operator's #qa webhook; neither the URL nor
token belongs in result context or run metadata. `createDiscordResultTransport` validates the official HTTPS webhook path and sends
`allowed_mentions: { parse: [] }`. Both supplied HTTP transports forward AbortSignal,
refuse redirects, discard error bodies and replace errors without retaining causes.
They require explicitly injected HTTP and credential callbacks. Custom transports
must preserve those bounds and never log requests/responses/secrets.
Each delivery has a five-second deadline (independently for each new flow, including
direct adapter callers) and replaces raw transport errors with
`QA result delivery failed`.

The five-second limit does **not** cover `presentation`: it has no built-in deadline
or cancellation signal and runs inside the DB transaction. The default 15-second
idle-in-transaction timeout can close the DB connection without canceling that JS
callback. A callback that never returns stalls this maintenance loop and shutdown;
one that returns after the DB timeout may still send externally but fail to persist
the receipt/backoff, then retry at the next maintenance tick (one second by default).
This can also lose the PR transaction lock before delivery. Failed DB transactions
do not consume the persisted retry budget below. The deployment callback must bound
and cancel its own I/O well before the DB timeout; do not rely on the notifier's
five-second limit or PostgreSQL to do it. This limitation is documented, not fixed
by the delivery retry cap.

## Completion, concurrency and recovery

The maintenance loop only considers registered batches with at least one run and
all corresponding jobs terminal and cleanup-confirmed. Queued retries, missing jobs,
missing verdicts or quarantined resources delay all delivery. A run may appear
finished while **no batch commit/PR/Discord result arrives**. This wait has no time
limit and no proactive waiting notification. Inspect the jobs' state and `cleaned_at`
using [worker recovery](worker-recovery.md); confirm termination/revoke old capabilities
and use the supported recovery operation. Never set `cleaned_at` by hand to unblock
a notification. Only confirmed recovery can make the batch eligible.

The notification table stores one parent receipt per project/batch/channel. For
new-flow, `qa.result_notification_flows` stores a durable receipt per project/batch/flow,
with its own retry budget, due time, abandonment and `delivered`/`superseded` outcome.
Successful sends and supersession commit **one flow at a time**. Row locks prevent
simultaneous delivery of the same receipt; PR advisory locks serialize each
project/repository/PR/source while a flow is sent. Each flow gets a separate five-second
transport deadline; eight flows taking 800 ms each can all complete. A failed flow
does not prevent later flows from being attempted. Restarts and retries skip flows
already delivered or superseded, including successes in an otherwise abandoned batch.

`pr-label` keeps one Smoke comment; `new-flow` uses one marker per project and flow
identity. A newer **completed flow receipt**, including silent quarantine completion, supersedes an older pending flow: its parent
can still be pending or abandoned because another flow failed. A newer pending or
failed flow alone never suppresses the older confirmation. Different flows survive
even when an older batch finishes late; overlapping batches replace only shared
flows. A later label cannot replace or suppress any new-flow confirmation. This does
not implement acceptance of a flow.

The new-flow parent is an aggregate: completed only when every child is delivered or
superseded; abandoned only when every child is settled and at least one is abandoned.
Quarantined child results complete as `superseded` without sending a confirmation;
this also suppresses older pending results for the same project/repository/PR/source/flow. Already delivered comments remain unchanged.
While another child can still retry, the parent remains pending even if one child has
abandoned. Its attempts is the maximum child failure count and available_at is the
earliest active child's due time; inspect children to diagnose or reset a flow.
The other channels continue to use only their parent receipt and five-failure budget.

`PgResultNotifications` takes flow identities from persisted final runs. Direct
`GitHubPrCommentNotifier` callers must provide `details[runId].flow` for every new-flow
run; absent identity fails before any comment write. Identities are hashed in markers,
not taken from report URLs or user comment text. Direct adapters provide independent
deadlines but no database receipts; assemble `PgResultNotifications` for durable retries.

Migration 0012 backfills final flows from legacy new-flow receipts. For completed
receipts, the newest completed batch per project/repository/PR/flow is recorded as
delivered, older covered batches as superseded. Pending/abandoned receipts retain
their failure counts, due times and abandonment; incomplete batches still wait for
all jobs and cleanup. The old schema did not record partial successes in pending or
abandoned batches, so migration cannot reconstruct those external writes. After
stopping old workers, an operator should inspect legacy partial deliveries and rearm
the latest affected batch after repairing the destination; unknown partial successes
may be upserted once while establishing the new durable receipts. Never treat all
pending batches as already delivered.

The old project-only new-flow comment remains visible after the marker upgrade.
Users can see **duplicate confirmation requests** (the stale shared comment plus
new per-flow comments). Once the per-flow confirmations contain the required evidence,
the operator/user may manually delete the old shared comment; it has marker
`:new-flow -->`, without the extra flow hash. Do not delete current per-flow comments
or completed DB receipts as a cleanup step. Completed historical receipts are not
replayed automatically. Stop all older notification workers before this upgrade:
their whole-batch success and retry rules are incompatible with the new child receipts.

Within one PR/source (and flow for new-flow), "newer" means batch creation time and
ID, not commit ancestry or commit timestamp. Rerunning an old commit creates a newer
batch and may replace that flow's result for a newer commit. Discord does not
supersede batches: an old batch finishing late still sends its own summary. Use the
displayed commit to tell which revision a result describes. If a PR comment was
deleted, delivery recreates it.

A failed channel (or individual new flow) retries after **15, 30, 60 and 120 minutes**. The fifth recorded
failure sets `abandoned_at`; that receipt is no longer polled, even after a restart.
The constants exported from `@corvo/qa/worker` define the policy:

- `RESULT_DELIVERY_MAX_ATTEMPTS = 5` (initial attempt plus four retries).
- `RESULT_DELIVERY_INITIAL_BACKOFF_SECONDS = 900`, doubled after each failure.
- `RESULT_DELIVERY_RETRY_WINDOW_SECONDS = 13_500`: total scheduled waiting time
  before the last attempt, **3 hours 45 minutes**. This is not an elapsed-time deadline;
  cleanup waits, process downtime, maintenance cadence and transport latency can
  make wall-clock time longer. Existing pending `available_at` values remain as stored;
  the longer schedule applies when a failure is next recorded.

`attempts` counts persisted failures. Other successful channels and flows remain complete,
and run verdicts/execution are unchanged. Each committed failure logs its project,
batch, channel, number and next action (plus `flow_hash` for new-flow) through `onError` (default `console.error`):

```text
QA result delivery failed: project_id=project batch=batch-123 channel=discord attempt=2 retry-in=1800s
QA_RESULT_DELIVERY_ABANDONED project_id=project batch=batch-123 channel=discord attempt=5
```

Use the fixed `QA_RESULT_DELIVERY_ABANDONED` prefix as the log alert filter and group
by `project_id`/`channel` (and `flow_hash` for a specific new flow). It is emitted when abandonment is persisted, not on later
polls or restarts. Alert wiring is operator-run under H81=A; no alert destination is
configured automatically. A throwing `onError` is caught so other receipts in that
drain still run; the drain still rejects with the fixed aggregate failure. The
operator must keep the log sink working to receive the abandonment signal.

No provider error, token or URL is included. The worker can additionally print the
fixed aggregate `QA result delivery failed`. These are delivery diagnostics; DB
outages and the unbounded presentation callback can prevent failure accounting.
Shutdown waits for in-flight notification maintenance. A provider may accept a
request before the process/DB loses its acknowledgement: status and PR retries
converge, but Discord can repeat a message in that crash window. The cap does not
provide exactly-once external delivery.

### Inspect, abandon and rearm receipts

Use a trusted operator DB session with an explicit project/batch/channel scope.
The examples below use placeholders, not a real project. Inspect only status fields;
there is no need to print context, webhook configuration or artifact URLs:

```sql
SELECT project_id, batch_id, channel, attempts, available_at,
       completed_at, abandoned_at
FROM qa.result_notifications
WHERE project_id = 'project' AND batch_id = 'batch-123'
ORDER BY channel;
```

`completed_at` means delivered, superseded within the same PR/source, or suppressed
by quarantine (per flow for new-flow; every child must complete before the parent completes);
`abandoned_at` means disabled. Both null means pending, waiting for cleanup, or
backing off; compare `available_at` and the batch's jobs to distinguish them.
There is no automatic removal of abandoned rows. Stop the project's notification
maintenance and let in-flight delivery finish before manually changing receipts.
To stop a known-invalid pending destination while preserving its audit record:

```sql
UPDATE qa.result_notifications
SET abandoned_at = clock_timestamp()
WHERE project_id = 'project' AND batch_id = 'batch-123' AND channel = 'discord'
  AND completed_at IS NULL AND abandoned_at IS NULL
RETURNING batch_id, channel, attempts, abandoned_at;
```

Repair the App permissions, webhook binding or approved transport configuration
first. To retry an abandoned receipt once the cause is fixed, explicitly grant a
fresh five-failure budget and restart notification maintenance:

```sql
UPDATE qa.result_notifications
SET attempts = 0, abandoned_at = NULL, available_at = clock_timestamp()
WHERE project_id = 'project' AND batch_id = 'batch-123' AND channel = 'discord'
  AND completed_at IS NULL AND abandoned_at IS NOT NULL
RETURNING batch_id, channel, attempts, available_at;
```

For an outage affecting many receipts, stop maintenance, fix the cause, then preview
and bulk reset only the abandoned receipts for the affected project, channel and
incident interval. Replace the example interval; completed receipts stay excluded.
Run in a trusted operator session and inspect the `RETURNING` rows before `COMMIT`;
use `ROLLBACK` instead if the scope is wrong. Restart maintenance after committing.
This grants each selected receipt a fresh five-attempt budget and may produce a
burst of retries; narrow the interval into chunks for a large backlog.

```sql
BEGIN;
SELECT project_id, batch_id, channel, attempts, abandoned_at
FROM qa.result_notifications
WHERE project_id = 'project' AND channel = 'discord'
  AND completed_at IS NULL AND abandoned_at IS NOT NULL
  AND abandoned_at >= TIMESTAMPTZ '2026-10-26 00:00:00+00'
  AND abandoned_at < TIMESTAMPTZ '2026-10-27 00:00:00+00'
FOR UPDATE;

UPDATE qa.result_notifications
SET attempts = 0, abandoned_at = NULL, available_at = clock_timestamp()
WHERE project_id = 'project' AND channel = 'discord'
  AND completed_at IS NULL AND abandoned_at IS NOT NULL
  AND abandoned_at >= TIMESTAMPTZ '2026-10-26 00:00:00+00'
  AND abandoned_at < TIMESTAMPTZ '2026-10-27 00:00:00+00'
RETURNING project_id, batch_id, channel, attempts, available_at;
COMMIT;
```

For new-flow, inspect the child receipts as well (flow identities are stored metadata,
not URLs or provider errors):

```sql
SELECT project_id, batch_id, flow, outcome, attempts, available_at,
       completed_at, abandoned_at
FROM qa.result_notification_flows
WHERE project_id = 'project' AND batch_id = 'batch-123'
ORDER BY flow;
```

Resetting only the parent **does not** reset a new-flow budget. To bulk rearm abandoned
new flows in an incident window, use the following transaction after stopping
maintenance and fixing delivery. Preview the same scope first; add a `batch_id` and/or
`flow` condition to target a single flow. Delivered/superseded children remain untouched,
so recovery never resends them. The parent aggregates are recomputed on the next drain.

```sql
BEGIN;
SELECT project_id, batch_id, flow, attempts, abandoned_at
FROM qa.result_notification_flows
WHERE project_id = 'project' AND completed_at IS NULL AND abandoned_at IS NOT NULL
  AND abandoned_at >= TIMESTAMPTZ '2026-10-27 00:00:00+00'
  AND abandoned_at < TIMESTAMPTZ '2026-10-28 00:00:00+00'
FOR UPDATE;

WITH reset AS (
  UPDATE qa.result_notification_flows
  SET attempts = 0, abandoned_at = NULL, available_at = clock_timestamp()
  WHERE project_id = 'project' AND completed_at IS NULL AND abandoned_at IS NOT NULL
    AND abandoned_at >= TIMESTAMPTZ '2026-10-27 00:00:00+00'
    AND abandoned_at < TIMESTAMPTZ '2026-10-28 00:00:00+00'
  RETURNING project_id, batch_id
)
UPDATE qa.result_notifications n
SET attempts = 0, abandoned_at = NULL, available_at = clock_timestamp()
WHERE n.channel = 'pr' AND n.context->>'source' = 'new-flow'
  AND EXISTS (SELECT 1 FROM reset r WHERE r.project_id=n.project_id AND r.batch_id=n.batch_id)
RETURNING n.project_id, n.batch_id, n.channel;
COMMIT;
```

To stop one invalid new flow, set its child's `abandoned_at` (only if completed_at
is null), then let the next drain recompute the parent. Setting the parent's
abandoned_at stops the entire batch, including its other pending flows. Keep the
child records: they also protect successful results from stale overwrites.

Do not delete completed receipts: their existence prevents redelivery and stale PR
updates. If the registered repository/PR itself was wrong, keep the abandoned record,
fix trusted trigger registration and submit a new batch; do not widen a repository
allowlist or rewrite stored context merely to force a delivery.

## Public links and recording policy

Only supply links for published, scanned artifacts. `presentation.runs[runId]` may
contain `reportUrl` and `replayUrl`; return neither when publication/authorization
is unavailable. Its public HTTPS origin allowlist is shared with classification
notifications and defaults to no links. Reject userinfo, query, fragment, IP/internal
hosts, encoded/special path characters and recognizable private/credential paths.
This also tightens the pre-existing classification notifier from
[PR 1252](../../../ARCHITECTURE.md): report paths containing `%`
encoding or segments such as `internal`, `private`, `tmp`, `home` or `token` no
longer appear in classification notices either. Classification/routing still happen;
only the unsafe link is omitted. Supply a compliant public gateway URL instead.
The operator must ensure every allowed path is a public identifier rather than a
secret. URLs over 500 characters are omitted from rendered message bodies.

Never pass GCS signed URLs, webhook tokens or local paths into notifications. The
private GCS download API is not a notification link source. Before dashboard links
exist, provide an approved public report/replay gateway; if none exists, send the
summary without links. A gateway must perform its own authorization and retention
checks. ADR 0008 overrides the issue's MP4 example: use rrweb replay, never generate
or promise a `composite.mp4`. Failure-time deep links remain the dashboard workstream.

## Pending operator acceptance (H81=A)

1. Configure the dedicated QA GitHub App with commit-status write and issue-comment
   read/write permissions, install it only on the intended repository and verify
   returned App attribution. Leave `open-qa/smoke` outside required checks.
2. Wire the supplied transports to the QA App installation token resolver and #qa webhook; register the five trusted source mappings in the deployment bootstrap.
3. Provision/approve the public report/replay gateway and explicit HTTPS origins;
   verify scans, authorization and retention without exposing signed GCS URLs.
4. Run a failing staging smoke: check commit status and Discord report/replay links.
   Add the same PR label twice and check that one comment contains the latest result.
   Check nightly summary, two different new-flow confirmations surviving another label
   and a same-flow rerun replacing only its own confirmation,
   and silent remote runs.
5. Restart a worker between batches; simulate a transport failure and verify only
   that channel/flow follows the 3-hour-45-minute schedule and emits
   `QA_RESULT_DELIVERY_ABANDONED` after five failures; repair/bulk-rearm it
   and verify recovery skips delivered flows. With eight new flows and slow GitHub,
   verify every flow is delivered; abandon one flow and confirm an older batch cannot
   overwrite another flow already delivered by the newer batch. These external checks
   were not run by implementation tests.

Local fake verification (Docker PostgreSQL is required; unavailable Docker fails
the notification suite rather than silently skipping it):

```bash
pnpm --filter @corvo/qa test src/result-notifier.test.ts src/result-transports.test.ts src/worker/result-notifications.test.ts src/classification.test.ts --maxWorkers=2
```

## Flow quarantine entry notices

Apply migration `0013_flow_quarantine.sql` and grant runtime access to the three new
flow tables before upgrading notification workers. `drain()` filters final runs by
the immutable completion decision in `qa.flow_results` (current flow status is a
fallback for legacy/canceled runs), then drains `qa.quarantine_notifications` even
when no batch receipts were registered. One generation receipt is created
transactionally on entry after three consecutive flaky logical executions. It
uses the same project Discord #qa transport, a five-second deadline and persisted
1/2/4/8-minute retry schedule with five-failure abandonment. The owner label comes
from trusted `classificationOwners.flowOwner`; mentions remain disabled. Missing
ownership is displayed as `unassigned`. Public labels can contain ASCII letters of
either case, digits, underscores, spaces, dots and hyphens (1–96 characters,
starting with a letter, digit or underscore), such as `checkout.v2` / `QA Team`.
URLs/query syntax, mentions and credential-like/opaque token strings use fixed labels;
run IDs allow UUID or `run_<uuid>`, otherwise `run`. See the label contract in
[flow quarantine](flow-quarantine.md#validation). No separate webhook configuration is added.
Retry and final abandonment diagnostics use fixed `QA_QUARANTINE_DELIVERY_RETRY` /
`QA_QUARANTINE_DELIVERY_ABANDONED` prefixes with safe project ID, flow hash,
generation and attempt; raw metadata and provider errors are omitted. A throwing
logger cannot prevent subsequent due receipts from being attempted.
See [flow quarantine](flow-quarantine.md) for assembly, operator commands, retention
and the delivery-before-receipt crash limitation.

## Project event routes

Stop older notification workers and apply `0017_provider_notifications.sql` before
registering generic providers. Run only one worker version against the notification
queue during the cutover. The migration
backfills `kind` and `provider` on existing deliveries and retains the PR comment
and per-flow receipts. Generic routes use a stable receipt for each
project, batch, event kind and provider. They share the existing queue, terminal
checks, retries and abandonment policy. Register each batch after trusted submission
with `results.enqueue(projectId, batchId)`. Pass trusted legacy context as the
optional third argument to enable existing commit, PR or Discord notifications
alongside the new event routes.

```ts
import { ProviderRegistry } from "@corvo/qa-engine";
import { createWebhookNotification, PgResultNotifications } from "@corvo/qa/worker";

const registry = new ProviderRegistry().register({
  apiVersion: 1,
  id: "product-notifications",
  version: "1.0.0",
  notifications: [
    createWebhookNotification({
      id: "qa-webhook",
      url: deploymentConfig.qaWebhookUrl,
      secret: deploymentConfig.qaWebhookSigningSecret,
    }),
  ],
});
const results = new PgResultNotifications(db, {
  projects: [projectId],
  notifications: {
    [projectId]: {
      registry,
      routes: {
        "batch.completed": ["qa-webhook"],
        "flow.failed": ["qa-webhook"],
      },
    },
  },
  presentation,
});
```

`batch.completed` includes the final attempt of every flow once the batch settles.
`flow.failed` sends one event containing the final failed or errored flows in that
batch, including quarantined failures. To suppress alerts for those flows, have the
receiver filter out entries with `quarantined: true` and skip the alert if no entries
remain. Each flow includes any available allowlisted report or replay links.
Both kinds use `NotificationEvent` version 1, with `id`, `kind`,
`project`, `batch` and `flows`. A project can route each event to multiple providers.
Changing routes affects later registrations. Keep a provider installed until its
existing receipts settle.

### Roll back after migration 0017

An older worker can stop draining the entire queue when it reads a pending `event-*`
receipt, including when legacy PR comments are waiting. Before starting an older worker:

1. Disable all generic event routes and stop the newer notification workers and any
   producers that can still enqueue generic event receipts. Wait for in-flight work to stop.
2. Run the following SQL and commit it before starting the older worker. It abandons
   pending generic events and preserves their receipts, completed deliveries and legacy
   commit, PR and Discord notifications. The abandoned events will no longer be retried.
3. Keep migration `0017` applied and generic routes disabled while the older workers run.

```sql
UPDATE qa.result_notifications
SET abandoned_at = clock_timestamp()
WHERE channel LIKE 'event-%'
  AND completed_at IS NULL
  AND abandoned_at IS NULL;
```

## Webhook signature and replay protection

The built-in adapter sends JSON over HTTPS with a five-second deadline and refuses
redirects. Supply the URL and a secret of at least 32 UTF-8 bytes through trusted
deployment configuration. Restrict destination configuration to deployment operators
and reject destination URLs from project files, submission data and other user input.
The adapter omits the destination and signing secret from stored receipts, errors and
reports. Delivery succeeds on an HTTP `2xx` response. Other outcomes use the queue retry
policy.

The adapter sends `X-Open-QA-Timestamp` in Unix seconds and `X-Open-QA-Signature`
as `v1=` followed by lowercase HMAC-SHA256 hex. The signed message is the ASCII
timestamp, a literal period, and the raw JSON bytes. Verify before parsing the JSON.
The helper allows at most 300 seconds of clock skew. The sender signs each attempt
with its current time. Atomically deduplicate the signed event ID in the receiver so
that retries or repeated copies inside the five-minute window have no repeated effect.

```ts
import { verifyWebhookSignature } from "@corvo/qa/worker";

export async function handleOpenQa(request: Request, secret: string): Promise<Response> {
  const body = new Uint8Array(await request.arrayBuffer());
  if (
    !verifyWebhookSignature({
      body,
      secret,
      timestamp: request.headers.get("X-Open-QA-Timestamp") ?? "",
      signature: request.headers.get("X-Open-QA-Signature") ?? "",
    })
  )
    return new Response(null, { status: 401 });

  const event = JSON.parse(new TextDecoder().decode(body));
  // Validate the event and persist it with a unique key on event.id.
  // A duplicate is acknowledged with the same status as the original event.
  await persistEventOnce(event);
  return new Response(null, { status: 204 });
}
```
