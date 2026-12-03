# QA server API

> Framework only reads `web`, `app-user`/`appUser` and `product-bug`; convert old consumer data before upgrading.

`@corvo/qa/server` exports the Hono app factory `createQaServer` and PostgreSQL
composition root `startQaServer`. This is an API/queue boundary. Requests do not
start an engine, run doctor, read a checkout or provision a stage. The jobs worker
is delivered separately by [issue 1042](../../../ARCHITECTURE.md).
Local `pnpm qa run` continues to use file adapters.

## Assembly and identity

Call `startQaServer({ db, auth, objects, secrets, projects, alert })` from the
deployment entry point after applying the [QA migrations](postgresql.md).
`db` is an independent `QaDatabase`; `objects` implements `EventObjects` with
immutable writes and exact reads; `secrets` implements `CredentialSecrets`
(`addVersion` returns the full version reference **after disabling all previous
versions**; `revoke` must disable/delete the personal secret). `projects` maps each
QA project to `{ secretProject }`. Every project named in any identity grant must
exist in this map; startup rejects inconsistent configuration before listening.
The default listener is `127.0.0.1:4100`. Explicitly configure the deployment
listener, trusted proxy, verified PostgreSQL TLS, object storage, Secret Manager,
and an operational `alert` sink. `close()` stops the listener and maintenance;
the caller owns database shutdown. There is no environment-driven production
bootstrap or bundled cloud SDK client in this delivery.

`auth` contains independent verification functions and explicit project grants:

- `proxy: { verify, users, emailVerification }`: signed
  `CF-Access-JWT-Assertion`, verified email and exact email allowlist. A plain email
  header is never accepted. Configure the verifier's issuer/audience and an exact
  issuer entry in `emailVerification`: `{ claim: "email_verified" }` requires that
  signed claim to be `true`; `{ verifiedByIssuer: true }` explicitly trusts that
  issuer's email verification policy without requiring a particular claim.
  Missing issuer policy fails closed. Use issuer trust only after checking the
  deployed proxy's signed assertions and verified-email policy.
- `github: { verify, workflows }`: bearer OIDC, exact full
  `owner/repo/.github/workflows/file.yml@refs/heads/main` allowlist. The signed
  `repository`, `workflow_ref` and `ref` must agree. Other repositories, workflow
  files and refs are rejected.
- `google: { verify, subjects }`: bearer OIDC, explicit subject allowlist for
  the Scheduler service account. Use Google's trusted issuer/audience verifier.

Use `jwtVerifier(key, { issuer, audience })` for pinned keys or
`remoteVerifier(httpsJwksUrl, issuer, audience)` for a trusted JWKS endpoint.
RS256 is the default; signature, issuer, audience and expiry are mandatory.
Injected verifiers are trusted server configuration, never client input.
Each allowlist value is `{ [projectId]: permissions }`; available permissions are
`read`, `submit`, `cancel`, `credentials`, `publish`, `review`. Cache listing and approval require `review` and a human identity, even when automation has that grant. Automation must use team
credentials and cannot manage personal credentials or rerun as a human.
Both identity headers together fail closed. Identity/backend errors use fixed
messages without tokens or provider error bodies.

`exp` must be in the future, but there is no default maximum token age or token
revocation list. Set a short application session duration at the identity proxy.
For a stricter age limit, pass `maxTokenAge` to `jwtVerifier` (this also requires
`iat`). Remove a user's allowlist entry and restart every replica to revoke server
access, or wait for token expiry; existing live connections last at most another
30 seconds, bounded by expiry. Proxy logout alone does not invalidate an already
issued assertion at this API. Actual issuer/email policy compatibility is an
**上線前 blocker，待 orch 實跑**; fake-claim tests do not clear it.

All calls use `/projects/:projectId/...`; the shorter paths also work with
`X-QA-Project`. A conflicting path/header, unknown project or missing grant is
denied before repository access. Principal IDs derive from verified issuer and
subject; project credential owners derive from principal ID and project ID.
The persisted `batches.created_by` is the owner ID workers must pass to the
credential resolver, never a client-supplied email/user ID.
`read` is project-wide: readers see all users' batches, runs, events, artifacts and
leases in the project. Cancel and rerun remain owner-only (404 for other owners).
Public batch DTOs omit `createdBy`, including replays of older stored responses;
the private owner remains in the database for worker resolution and authorization.

## API contract

All mutations require `X-QA-Request: 1`. JSON inputs use strict shared Zod schemas
from `@corvo/qa-engine/protocol`; bodies are limited to 1 MiB. Reads use
`Cache-Control: private, no-store` and vary on both identity headers and project.
There is no shared response cache. GETs have no execution or publication effects.
The app supplies no CORS headers: browser clients must use the same origin or a
trusted proxy. General request limits and WAF belong at that proxy. Each app
instance separately caps simultaneous SSE connections at two per principal across
projects (`createQaServer.liveConnectionsPerPrincipal` can override it); additional
connections receive 429 with `Retry-After: 1`. Multi-replica deployments need a
proxy-level aggregate cap. Connections release their slot on close or abort.

Identity parsing caps a token at 32768 characters. The default Node listener's
combined request-header limit is about 16 KiB, so oversized headers can receive
431 before reaching authentication; proxy limits can be lower. This is distinct
from the model token in the JSON credential body.

| Method/path (after the project prefix)                       | Contract                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /batches`                                              | `Idempotency-Key` (1–128 letters/digits/underscore/hyphen), `{ flows: [publishedId], target, runtime?, modelAccess?, commit?, retries? }`. Runtime is `claude-code` or `pi`; model access is `personal` (default) or `team`; retries is 0 or 1. Returns `BatchDto`.                                                                                                                              |
| `GET /batches?limit=20&offset=0`                             | Scoped `BatchesPage`, limit 1–1000.                                                                                                                                                                                                                                                                                                                                                              |
| `GET /batches/:id`                                           | `BatchDto`, or 404.                                                                                                                                                                                                                                                                                                                                                                              |
| `GET /runs/:id`                                              | `RunDto` with committed lastSeq and terminal verdict/time; raw metadata and failure text are excluded.                                                                                                                                                                                                                                                                                           |
| `GET /runs/:id/screen`                                       | Project read permission; `{available: boolean}` only. False when absent/finished. Worker injects private `screenAccess(project, runId)`; no endpoint or capability is returned or stored in artifacts/metadata.                                                                                                                                                                                  |
| `GET /runs/:id/screen/frames`                                | Project read permission and owning active run; proxies bounded `{view, png}[]` with no-store. Stage capability remains server-side. Missing/finished screen is 404; unavailable capture is a fixed 503.                                                                                                                                                                                          |
| `GET /runs/:id/events?after=0&limit=100`                     | `EventsPage`, ordered committed object events strictly after seq. `next` is the last returned seq, or the requested cursor if empty.                                                                                                                                                                                                                                                             |
| `GET /runs/:id/live?after=0`                                 | SSE `run-event` with `id: seq`; reconnect with `after` or `Last-Event-ID`. `cursor` heartbeats do not advance past persisted data. Connections close after 30 seconds or token expiry, and earlier after terminal catch-up.                                                                                                                                                                      |
| `POST /runs/:id/cancel`                                      | Owner only; marks queued/running jobs `cancel-requested`. The worker owns stage termination.                                                                                                                                                                                                                                                                                                     |
| `POST /runs/:id/rerun`                                       | Human owner plus idempotency key; queues that run's flow with the original batch settings.                                                                                                                                                                                                                                                                                                       |
| `GET /credentials`                                           | `CredentialsPage`, only the caller's runtime/state/expiry; no token, secret name or version reference.                                                                                                                                                                                                                                                                                           |
| `POST /credentials`                                          | `{ runtime, kind, token, expiresAt }`; nullable millisecond expiry, otherwise strictly in the future. Claude Code accepts only `claude`; Pi accepts only `anthropic-key` and `openai-key`. Values go to Secret Manager, references/expiry to PostgreSQL.                                                                                                                                         |
| `DELETE /credentials/:id`                                    | ID is `claude-code` or `pi`. Removes the link before backend revocation, so a backend failure leaves new runs disconnected.                                                                                                                                                                                                                                                                      |
| `GET /cache/pending`                                         | Human `review` grant; latest pending replacements in this project, including full commands and `id` (`<key-sha256>:<version>`). Responses use the shared redactor.                                                                                                                                                                                                                               |
| `POST /cache/:id/approve`                                    | Human `review` grant and `X-QA-Request: 1`; atomically activates the latest pending version. Rescans private data under the write lock and records verified `approvedBy` and millisecond `approvedAt`. Returns `{ id, approval: "approved", approvedBy, approvedAt }`; malformed ID returns 400; self-review, missing/local `healedBy`, private contents and repeated/stale approval return 409. |
| `POST /cache/:id/reject`                                     | Human `review` grant and `X-QA-Request: 1`; atomically marks the latest pending version rejected, preserves history and restores the previous active replay. Records verified `rejectedBy` and millisecond `rejectedAt`; returns `{ id, approval: "rejected", rejectedBy, rejectedAt }`. Malformed ID returns 400; repeated/stale or concurrently resolved review returns 409.                   |
| `GET /leases`                                                | `LeasesPage`, public ID/run/state/expiry only. No private resources, ownership or fencing credentials.                                                                                                                                                                                                                                                                                           |
| `PUT /publications/:kind`                                    | Trusted `publish` permission; kinds `catalog`, `configuration`, `diagnostics`. Strict publication schema, matching project and monotonic capturedAt. Identical retries succeed; stale/conflicting versions return 409.                                                                                                                                                                           |
| `GET /catalog`, `/configuration`, `/targets`, `/diagnostics` | Persistent explicit publication; `/targets` aliases configuration. Missing is `not-recorded`; unsupported/invalid stored data is `unknown`. Neither is treated as a successful empty catalog/healthy environment.                                                                                                                                                                                |
| `GET /runs/:id/snapshot`                                     | Project-matching versioned execution snapshot, `not-recorded`, or `unknown`. No backfill.                                                                                                                                                                                                                                                                                                        |
| `GET /runs/:id/artifacts/*`                                  | Exact scoped DB path and object digest, up to 64 MiB, passing worker scan receipt; forced octet-stream attachment with sandbox CSP. Traversal, malformed paths, corrupt/unscanned objects and known secrets are blocked.                                                                                                                                                                         |

Submission uses a project/principal/key unique constraint and transaction lock.
It persists the batch, queued run records and jobs atomically. Replaying the same
key/body returns the original batch even after server restart; different content
returns 409. No event or stage work happens in the request. Event appends retain
`PgRunStore.appendChunk`'s stable chunk ID, integrity checks and committed cursor:
lost responses can be retried with identical content; changed duplicate seq or
chunk content is refused. Only committed immutable objects reach SSE/read pages. Event page limits reach the
chunk reader, which stops downloading once enough events are available. Batch lists
order by indexed `server_submissions.created_at`; additive migration
`0006_submission_created` backfills old response timestamps and keeps a default
for older explicit-column writers.

Publications carry `projectId`, `schemaVersion: 1`, `source: worker|cli`,
`revision` (SHA-256 hex), `capturedAt` (UTC ISO), and strict `data`. Catalog contains
flow IDs/names/tags/revisions/prod policy. Configuration contains target names,
HTTP(S) origins without path/query/credentials, allowlists, prod policy and
time zone. Diagnostics contains target and named check statuses, without raw
errors or server-environment guesses. Worker/CLI publication must be explicit;
these endpoints do not derive diagnostics from the API host. Data remains
readable without a checkout and across process restarts.

The worker must register credential values in its redactor and scan all artifact
files before publishing `run.metadata.artifactScan = { status: "passed", files:
{ [relativePath]: sha256 } }`. An exact digest match is required by the download
reader. A receipt is a trusted worker attestation, not arbitrary client input;
this API exposes no metadata/receipt mutation. The server additionally rejects
secrets explicitly injected by trusted server assembly; credential connection never
adds user input to the server's shared redactor. Model credential masking belongs
to the worker's per-run execution redactor. The API cannot discover arbitrary
unknown secrets or scan image text. Secret references
and private environment/config fields are never read DTO fields.

Cache review never accepts identity from the request body. Trusted worker assembly must pass the verified originating principal id as `EngineOptions.principalId` to persist `healedBy`; project-scoped user IDs are not principal IDs. Share the same `SecretRedactor` with engine and `PgReplayCache(db, projectId, redactor)`. The server queues jobs and does not assemble this worker. Legacy pending entries without a known heal identity cannot be approved through the server; reject them and regenerate through the trusted worker. Reject does not require independent review; only approve enforces separation from the healer. Rejected versions are excluded from active selection, retain their version numbers and allow a later heal from the restored active source. Local CLI/cache serve uses trusted `local` identity and permits self-review.

## Credential input and operational errors

Model tokens must contain 32–65536 visible ASCII characters and match the selected
runtime/kind. `claude-code`/`claude` requires `sk-ant-oat01-`, `pi`/`anthropic-key`
requires `sk-ant-api03-`, and `pi`/`openai-key` requires `sk-` excluding `sk-ant-`.
After the prefix only letters, digits, `_` and `-` are allowed. These are input
format checks, not a provider validity or balance probe. Invalid format, runtime,
kind or past expiry returns 400 before secret storage. A reconnect must disable
previous secret versions before returning the new reference.

The API records fixed error categories (`identity-rejected`, `identity-verifier`,
`identity-keys`, `repository`, `secret-manager`, `object-store`, `invalid-request`,
`conflict`) with a matched route template and authorized project where available.
Authentication failures use the fixed route `authentication`. Provider error
messages, error names, stacks, request headers and token values are never logged.

| Status | Cause                                                                           | Action                                                                                                                   |
| ------ | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 400    | Invalid input, model token/expiry or automation using personal access           | Correct the input; automation must use team access.                                                                      |
| 401    | Missing, expired, invalid identity or verifier/key failure                      | Reacquire the identity token; if it persists, ask the operator to inspect category logs and issuer/audience policy.      |
| 403    | Missing project/grant, conflicting project headers or missing `X-QA-Request: 1` | Check project permissions and mutation headers.                                                                          |
| 404    | Missing resource or another owner's cancel/rerun                                | Check the ID, project and owner.                                                                                         |
| 409    | Idempotency key reused with changed input, or conflicting publication           | Retry the identical request, or use a new key for intentional new work.                                                  |
| 413    | JSON body exceeds 1 MiB                                                         | Reduce the request.                                                                                                      |
| 429    | Principal's SSE connection cap reached                                          | Close unused streams and honor `Retry-After`.                                                                            |
| 431    | Node/proxy combined header limit exceeded                                       | Reduce headers; check deployed header limits.                                                                            |
| 503    | Database, secret/object backend or stored-data failure                          | Ask the operator to inspect category logs; revoke failures need backend cleanup even though the link is already removed. |

## Deployment probes

Every API path, including unknown paths and OPTIONS, requires identity; there is
no anonymous `/health`. The deployment root must provide a separate private health
listener or an outer router with dedicated probe routes, forwarding all API traffic
through `app.fetch` unchanged. Keep the probe listener reachable only by platform
probes. Liveness should test process responsiveness; readiness should test the
configured backend dependencies and stop accepting traffic during shutdown. Do not
embed user identity tokens in probe configuration. Orch must test actual GKE/Cloud
Run liveness/readiness, backend failure, recovery and shutdown routing before
launch (**待 orch 實跑**).

## Lease expiry

The composition root runs `quarantineExpired()` at startup and every 30 seconds,
without overlapping sweeps. Each sweep counts **all** currently quarantined leases
for the project. A nonzero count sends `leases-quarantined` immediately on startup,
when it differs from the last successfully notified count, or one hour after the
last successful notification. Scanning continues every 30 seconds independently;
unchanged counts suppress both the warning log and notification until the repeat
interval elapses. `startLeaseMaintenance` accepts separate fourth `intervalMs`
and fifth `alertIntervalMs` arguments (defaults: 30,000 and 3,600,000 ms).
A zero count clears the reminder state, so a later quarantine alerts immediately.
Reminder state is per process: restarting alerts on persisted quarantine even
without a new expiry. Failed deliveries retry on the next sweep; sweep/alert
failures send `lease-maintenance-failed`.
It never recovers/reallocates a quarantined resource automatically. Operators must
confirm the old stage is stopped and capabilities revoked before recovery.
The conductor recognizes the typed `StaleLeaseError` during release so a fenced
expired lease does not interrupt remaining stage/artifact cleanup; other release
errors still appear in cleanup errors.

## Verification

```bash
pnpm --filter @corvo/qa test src/server src/remote-command.test.ts --maxWorkers=2
pnpm --filter @corvo/qa-engine test src/conductor.test.ts --maxWorkers=2
```

Tests use a disposable Docker PostgreSQL with random credentials, fake secret
storage, fake verifier claims and locally generated signing keys. PostgreSQL
contracts explicitly skip when Docker is unavailable. No staging or live identity
provider is used. Actual proxy claim compatibility is an **上線前 blocker**: orch must verify a real
signed assertion against the exact issuer/audience, select its email-verification
policy and confirm both permitted login and rejected forged/foreign identities.
GitHub/Google audience and IAM settings, Secret Manager version disabling and
revocation, GCS receipts, worker stage cleanup and deployed liveness/readiness
probes remain **待 orch 實跑** with the deployment composition.

## Failure classification and human labels

`startQaServer` binds a project-scoped `PgClassificationStore`. Direct app assembly
must inject `classifications(project)`. Apply migration `0018_classification_registry`
before deploying these readers and writers. Run metadata retains the complete
automatic or human decision. `qa.classification_labels` retains each correction
with its original prediction. See [failure classification](classification.md)
for registry configuration and upgrades.

- `GET /projects/:project/runs/:id/classification` requires `read` and returns
  `{ classification, labels }`. Older values retain their recorded category.
  New decisions include the taxonomy identity and review axes. A decision can
  have `category: null` when it needs review.
- `PATCH /projects/:project/runs/:id/classification` requires `review`, a verified
  **human** identity and `X-QA-Request: 1`. Body is strictly
  `{ "category": "test-case", "reason": "Intentional UI change" }` with optional
  `taxonomy: { project, version }`, `origin`, `cause` and `flakiness`. The category
  must be active for the authorized project and any supplied identity must match
  its active version. Invalid membership or identity returns 400. The reason is
  trimmed, nonempty and at most 2,000 characters. The server supplies modifier,
  time and prediction fields.
  Only failed/error runs are eligible (409 otherwise); missing/cross-project runs
  return 404. The response is the complete updated record.

Labels carry `modifiedBy` from the authenticated principal, millisecond
`modifiedAt`, category, reason and the original prediction. Row locks serialize
concurrent edits. Automatic saves preserve human overrides. Classification reads
lock the run while reading its audit history, so values cannot mix revisions.
Reads and writes use the API's normal private/no-store and project scope policy.
No notification delivery or engine/model execution occurs in these endpoints.

## Measured run usage

`GET /projects/:projectId/usage?flow=<flow-id>` requires project read access and returns `{ samples: RunUsage[] }`, newest first, at most five completed measured attempts (including failures, excluding `errorReason: "budget"`). Invalid flow IDs return 400; a custom repository without a usage reader returns 503. The CLI uses these samples for preflight confirmation; no model or stage is started by this endpoint.

Run results optionally include `usage` and `errorReason: "budget"`. Lease expiry never sets the budget reason. USD limits stop work once reported spend reaches the limit. Overshoot depends on runtime reporting frequency; there is no 110% guarantee (H96=A). Pre-call hard limits are tracked separately in [#1266](../../../ARCHITECTURE.md). A failed actor outcome survives a later review budget interruption, with an incomplete review and normal retry eligibility. Budget-based env classification and infra routing apply only to error/unresolved outcomes; failed outcomes keep normal classification and owners (for example product-bug goes to the area owner, while an incomplete review still follows the agent rule). Discord summaries may still mark budget exhaustion. Usage has input/output tokens, optional cache read/write tokens and `costUsd`, plus `actions` and `minutes`. The schema keeps `e2bMinutes` optional for generic consumers, but the conductor writes it for every run: E2B minutes cover provisioning through stage cleanup, while local runs and runs without a started stage record 0. This measures the observed lifecycle, not cloud billing. Missing cost means unavailable or subscription billing, not a zero price. Batch detail includes `usage`, summed across persisted attempts in that project and batch. Dollar totals use `qa.runs.cost_usd`, including recorded spending from unfinished and legacy attempts; other usage fields sum final measured usage. Batch `costUnavailableRuns` counts attempts with no recorded price; run results include `costStatus: "recorded" | "unavailable"` (subscription or missing price). A legacy nonzero `cost_usd` is recorded even without usage JSON; absent token/action usage is not synthesized. Explicit `usage.costUsd: 0` is recorded, while the legacy default zero alone cannot establish a reported price. Public dollar values, including usage events, are rounded to six decimal places; stored accounting remains unrounded. CLI `/usage` 404/503 responses fall back to no history; authentication and other errors still fail. Migration `0014_run_budgets.sql` adds the JSON usage and error reason columns; apply it before deploying these readers/writers.
