# Optional self-hosted API and worker

This is a synthetic, single-host recipe for the installed open-qa candidate train.
It runs the real PostgreSQL queue, migrations, worker engine, signed identity
checks and read API. The executor, stage and model are fakes: no browser, model
account, E2B, GCS or cloud resources are used. No source checkout or TypeScript
loader is needed to run the assembled services. It is an executable starting
point for consumer-owned deployment wiring, not a hosted multi-tenant service.

Local CLI and read-only Studio remain the default. Installing or using them does
not require PostgreSQL, cloud configuration or model credentials; these are
selected only by consumers who use the corresponding adapters. Some optional
adapter SDKs are currently dependencies of the candidate package, but installation
does not connect them or provision their services.

## Prepare a reproducible consumer

Use Node 22.23.4 on Linux glibc with Docker and npm. Build the **complete seven
package train**, including Studio, as described in `apps/qa/docs/distributions.md`.
The scope and version below are provisional; these commands do not publish.
From the framework checkout:

```sh
pnpm --filter @corvo/qa build:distribution --out "$HOME/.cache/open-qa/build-1" --scope @open-qa-candidate --version 0.0.0-candidate.1
node apps/qa/scripts/prepare-self-hosted.mjs "$HOME/.cache/open-qa/build-1" "$HOME/.cache/open-qa/self-hosted-1"
cd "$HOME/.cache/open-qa/self-hosted-1"
npm ci --no-audit --no-fund
node accept.mjs
```

The preparation script packs the generated packages, copies this recipe, rewrites
its imports to the chosen scope, and creates `package-lock.json` and `candidate.json`
with SHA-256 hashes of all seven archives. Preserve the entire generated directory
except `node_modules` and `accept-*` as the deployment input; another clean directory
can reproduce the installation with `npm ci`. The lock pins transitive dependencies
and the archives include the migration journal/SQL and runtime assets. Native
packages and Studio must match the build OS/architecture; this recipe does not
claim cross-platform or bit-for-bit image reproduction. No container image is
published or needed: API and worker run as separate Node processes. An operator
containerizing this recipe must also pin the Node/PostgreSQL image digests and
qualify its native dependencies. `postgres:17-alpine` is the replaceable local
fixture baseline, not an immutable production image pin.

`accept.mjs` starts its own disposable PostgreSQL container on an ephemeral
loopback port and creates a new private state directory with a generated signing
key and one-hour synthetic tokens. It never reads `QA_DATABASE_URL`, dotenv, cloud
credentials or host model login files. It checks:

- Packaged migration on an empty DB, rerun, and another rerun after persisted jobs.
- Real queue → fake executor/engine → immutable disk objects → authenticated read
  API, including event chunks and artifact bytes.
- Missing/tampered signatures, wrong project, read-only mutation and missing
  `X-QA-Request: 1` rejection; credential routes remain disabled.
- Running and queued cancellation; SIGTERM drains the active job.
- API and worker process restart preserve artifacts and queued jobs.
- SIGKILL, expired lease, retained capacity until confirmed old-process exit,
  then recovery and a new successful run. Only in this disposable test, SQL moves
  the lease deadline into the past to avoid a two-minute wait.
- Same-content object retries succeed; conflicting bytes cannot overwrite them.

The verifier deletes only its own container and temporary state. It fails if
Docker/PostgreSQL is unavailable; a skipped integration run is not acceptance.
It intentionally validates the candidate's JS exports, not workspace symlinks.
Run the full distribution verifier separately for CLI/Studio browser, session,
origin, scope and packaging coverage.

## Start the services manually

In the generated consumer directory:

```sh
docker compose -p open-qa-example up -d --wait
node service.mjs init ./state 'postgresql://example:synthetic-local-only@127.0.0.1:55432/open_qa_example?sslmode=disable'
node service.mjs migrate ./state
node service.mjs api ./state
# In another terminal, in the same directory:
node service.mjs worker ./state
```

The example config validator accepts only the dedicated `open_qa_example` database
on loopback; it rejects URL options that can override that host. The Compose
password is deliberately synthetic and must never be reused outside this local
example. Do not point this recipe at an existing/shared database. Migration is an
explicit operation, never a side effect of API/worker startup. No new migration or
schema change is introduced by this recipe. Back up before upgrades, stop workers
before applying a new train, retain the matching artifacts and migration journal,
and follow the packaged migration notes. Downgrading packages does not undo SQL;
there is no automatic destructive down migration.

`state/config.json` is validated at startup and holds the DB URL, loopback API
port (4100, or 0 for an ephemeral port) and public verification key.
`state/tokens.json` holds local operator/reader assertions; the signing private
key is discarded after initialization. Both files are private (0600) in a 0700
directory. Tokens expire after one hour. Initialize a new state directory for a
new isolated exercise; this example has no token-refresh or real identity service.
Do not commit/copy tokens into images or print them in logs. The API trusts only
verified signed assertions, derives identity from their issuer/subject, and grants
`operator@example.test` read/submit/cancel on `workshop`; `reader@example.test`
gets read only. No credentials, review or publication grants are issued.

A request helper can read `tokens.json` and send its operator value in
`CF-Access-JWT-Assertion`. Submit `POST /projects/workshop/batches` with
`X-QA-Request: 1`, a unique `Idempotency-Key`, JSON content type and this body:

```json
{
  "flows": ["hello"],
  "target": "local",
  "runtime": "claude-code",
  "modelAccess": "personal",
  "commit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "retries": 0
}
```

Only `hello` and `slow` (a three-second fake turn) are supported. `claude-code`
is a protocol selector here; the assembly injects `ScriptedRuntime` and never
starts Claude or reads a login. `accept.mjs` demonstrates complete requests,
run IDs, `POST /runs/:id/cancel`, and artifact reads without printing assertions.

Each process logs its readiness and an ephemeral loopback health port. `GET
/healthz` on that port checks PostgreSQL and migration readiness; it exposes no
identity/configuration and returns 503 when DB access fails. It is a dependency
probe, not proof that an external executor works. API requests use the separate
API port and always require identity/project scope. Keep all these ports private.

SIGTERM/SIGINT stop health service, stop accepting work, drain active execution
and close DB pools. Give real workers a shutdown deadline exceeding their maximum
run and cleanup time. A forced kill leaves the job fenced and capacity reserved.
The default two-minute lease expiration alone does not release it. This fake
assembly requires an operator witness at
`state/confirmed-stopped/<sha256-of-old-worker-owner>` containing the exact old
owner string, written **only after observing that process exit**. The verifier
writes it only after receiving the child's SIGKILL exit event. Missing/mismatched
witnesses keep capacity quarantined. Worker owner values are unique per process
and logged at readiness. Never copy this witness mechanism to a real executor:
there you must also revoke provisioning capabilities, reconcile in-flight creates,
and confirm every provider stage stopped. Do not delete slots/leases to recover.

Disk objects are shared by API and worker under `state/objects`; their names are
hashes of logical keys. Atomic create-only publication prevents partial overwrite,
and API reads verify the catalog scan receipt, size and checksum. The publisher
only emits a fixed synthetic `report.txt`; it checks those exact bytes and records
a job-fenced receipt. The assembly explicitly initializes `recordKeep: all` under
the worker's owner/epoch/lease fence and uses the catalog's project/batch/run object
namespace. It is **not** a scanner for arbitrary real run directories.
Event chunks persist alongside reports; the fake stage produces no recordings.
Private local directories are not
a boundary against another process with the same UID. There is no automatic
retention, backup, quota or multi-host filesystem support in this adapter. Stop
both services before removing this example's data; `docker compose -p
open-qa-example down` preserves PG data, while `down -v` explicitly deletes it.

## Consumer deployment boundary

Production adapters are opt-in. A consumer must provide its own identity issuer,
project grants, TLS/reverse proxy, migration/runtime database roles, immutable
flow checkout/revision verification, credential resolver, executor lifecycle,
complete artifact scan/publication, retention/backups and resource limits.
Use direct/session PostgreSQL for migration and credential operations. Migration
owns DDL/ledger; API/worker runtime should have only the documented DML grants.
The local recipe uses its disposable owner role for brevity and is not a
production role policy. GCS and E2B are replaceable adapters, not prerequisites
of the framework. Each consumer supplies its own project/account, bucket, service
identity, model keys, E2B team/template and billing; there is no shared credential,
trust relationship, project ID, bucket or internal endpoint in this example.

Studio remains read-only, binds `127.0.0.1`, and retains its nonce-to-session,
origin and scope checks. **Do not put local Studio or this synthetic API behind
public ingress.** Self-hosted API identity is separate from Studio's local session.
Hosted identity, tenant isolation and retention policy require follow-up design;
this recipe does not implement or promise them. Do not turn on unreviewed flow
execution or reuse fake recovery/publication adapters for real provider workloads.
