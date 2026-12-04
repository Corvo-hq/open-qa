# Flow quarantine and repeat

> Framework only reads `web`, `app-user`/`appUser` and `product-bug`; convert old consumer data before upgrading.

By default, three consecutive **logical executions classified as flaky** quarantine a flow
in QA PostgreSQL. A logical execution includes its automatic retry: a failed attempt
followed by a verified same-revision pass counts once as flaky, rather than a
failure followed by a streak reset. A plain pass or another classification resets
the streak. Cancellation does not count. Concurrent completions are serialized by
project/flow in database completion order, and execution IDs prevent double counting.

Quarantined flows continue to run, acquire fresh resources and preserve their raw
verdicts, events and artifacts. They do not contribute to CLI failure exit codes or
batch blocking results. Artifact scan failures still block sharing. A PostgreSQL repeat
can release quarantine automatically when its trial group meets consumer policy. State is project-wide
across targets; separate project IDs are required for independent policies.

## Database and worker assembly

Apply additive migration `0013_flow_quarantine.sql` with `db:migrate` before
upgrading workers. `qa.flow_statuses` holds status, streak, owner and latest repeat;
`qa.flow_results` holds the immutable per-execution quarantine decision;
`qa.quarantine_notifications` holds one entry notice per quarantine generation.
The tables have no foreign key to runs, allowing local file-backed runs to retain
only their quarantine metadata in PostgreSQL. Retention must include these tables.
Grant runtime SELECT/INSERT/UPDATE on all three tables. Do not mix old and new
workers: old workers neither count nor suppress quarantined results. Additive SQL
compatibility does not imply compatible notification behavior. Deployment order:

1. Stop accepting new jobs and pause result delivery.
2. Drain old executions or reconcile their uncertain cleanup; confirm **all old
   execution and notification workers have stopped**.
3. Check the latest merged migration journal, apply migrations, and start only
   the new worker version before resuming submissions/delivery.

The proposed deployment in [PR 1259](../../../ARCHITECTURE.md)
uses RollingUpdate with maxSurge=1/maxUnavailable=0, which permits mixed versions.
Do not enable or update it with that default sequence. The deployment owner must
coordinate the stop/drain/start sequence above (or separately implement compatible
version fencing); this PR does not add a deployment mechanism.

`PgJobQueue` records the decision transactionally after final retry cleanup.
`createJobExecution` stores classifications with the job ownership fence. Supply
`prepare(...).options.classificationOwners.flowOwner` from trusted project ownership
configuration; it is copied into the status/entry receipt. Do not derive owners or
destinations from page/model output. Missing ownership is visible as `unassigned`
in the entry notice and CLI; configure it before enabling production delivery.
An `unassigned` message does not count as notifying the designated owner.

Trusted preparation can still inject `options.notifier` and `classificationOwners`
for the existing classification routes. The queue defers these notices until the
final retry classification and immutable quarantine decision commit, then sends
one notice per classified run only for active flows. Env routes to the infra owner;
product-bug routes to the area owner. Cleanup recovery in the same process uses the
same deferred callback. Classification notices retain the existing best-effort
contract: callbacks are held in memory. Process death can lose them; so can cleanup
recovery by another worker, even while the originating worker remains alive. The
recovering worker cannot reconstruct the trusted notifier/owner assembly. The
originating queue releases callbacks for cleaned/deleted jobs on its next successful
cleanup scan (normally every second), preserving callbacks for unconfirmed cleanup
and local completion in progress. This bounds retention after cross-worker recovery,
not delivery loss. No durable classification outbox is added: persisting trusted routing
and delivery receipts would require a separate delivery design. Quarantine entry
notices use the separate durable receipts below.

`PgResultNotifications.drain()` also drains quarantine entry notices using the
existing project Discord transport bound to #qa. This works without a registered
batch result receipt, including local runs sharing that database. Entry notices
contain the owner label with mentions disabled. A successful receipt prevents
ordinary duplicate sends across workers/restarts. Failed delivery retries after
1/2/4/8 minutes and abandons after five recorded failures. Inspect/rearm the
entry's `attempts`, `available_at`, `completed_at`, `abandoned_at` only after fixing
the transport. Safe diagnostics use `QA_QUARANTINE_DELIVERY_RETRY` with
retryDelaySeconds, or `QA_QUARANTINE_DELIVERY_ABANDONED` on the fifth failure, plus a
safe project identifier, SHA-256 flow hash, generation and attempt. Raw flow/owner,
URLs and provider errors are omitted. Logger exceptions do not skip other entries.
As with existing Discord results, a crash after delivery but before
receipt commit can produce a duplicate; the external transport has no idempotency key.

Result summaries exclude quarantined executions at completion, including the
third flaky execution. Existing status/summary text also includes the quarantined
count (for example `0 blocking flows, 0 failed, 0 errors; 1 quarantined`). Mixed
batches show active verdicts plus that count; silent results do not create new notices. An all-quarantined
batch sends no PR/Discord result, and completes its commit status successfully with
zero blocking flows. New-flow receipts for quarantined results complete as `superseded` without sending
a confirmation, and suppress older pending confirmations for the same flow and PR. Already delivered comments remain unchanged. A release
does not retroactively publish old results.

## Operator commands

Use the QA database, never the product database. Credentials come only from the
operator process environment; these commands do not load database credentials
from `.env` files. Migrations are explicit, not automatic.

```bash
pnpm --filter @corvo/qa db:migrate
pnpm qa quarantine list --project demo
pnpm qa run .qa/flows/smoke.flow.yaml --repeat 5 --retries 0
pnpm qa quarantine release smoke --project demo --generation 1 --group '<trial-group-id>'
```

Set `QA_DATABASE_URL` before running these commands. For list/release, project
selection is `--project`, then `QA_PROJECT_ID`, then `--root`'s `config.yaml`
(`.qa` by default). Local run always uses its configuration's `projectId`.
Local run records quarantine metadata automatically when `QA_DATABASE_URL` is set;
run events/artifacts remain in the selected RunStore. With no database configured,
existing local runs still work and repeat prints statistics, but cannot enforce
database quarantine or save repeat history. It explicitly reports unsaved repeat
results. Trusted assemblies can instead inject `EngineAdapters.flowStatus` using
`PgFlowStatus` from `@corvo/qa/postgres`.

Because project/flow policy spans targets, local debugging with the same database
and project ID can quarantine a staging flow. For an independent local policy,
use a separate QA root/config with `projectId: demo-local` instead of staging's
`projectId: demo`; keep local flow keys unchanged. `--project` on list/release must
match the intended config's project ID; run has no project override.

`--repeat` accepts 1–100 iterations of exactly one selected flow. Each iteration
creates a new engine, stage, run ID and lease acquisition, and completes cleanup
before the next. Replay reads are disabled to exercise the agent each time;
normal successful cache writes remain enabled. `--retries` defaults to 1 and applies
inside each iteration; use `--retries 0` for the raw first-attempt pass rate.
The summary reports the final verdict and effective failure category per iteration
and the pass fraction. A retry pass still displays `flaky`. Interrupted repeats
save all recorded iterations, including the canceled run. The summary separates
non-canceled `completed/requested` from `canceled`; pass rate uses only non-canceled
iterations. For example, one pass, one failure and one cancellation out of five
requested iterations show `2/5 completed · 1 canceled · 1/2 passed (50.0%)`.
Cancellation on the first iteration shows `0/0 passed (0.0%)`. The most recently
started repeat wins if repeats overlap. An ordinary run does not erase this history.
`quarantine list` and `quarantine release` use the same summary calculation, including
for repeat records saved by older versions. When those records include a canceled
iteration, their displayed completed count decreases and the pass fraction excludes
that iteration. This changes presentation only; stored records are not rewritten.
Each iteration is a real logical execution and updates the streak: an active flow
can enter quarantine during repeat and enqueue its single entry notice. Later flaky
iterations continue increasing the streak. Four iterations that each fail then pass
on retry create eight stages, end at streak four, quarantine iterations three/four,
and show 100% final passes with four flaky categories. A 100% pass rate alone does
not establish stability.

If raw execution completes but quarantine metadata cannot be saved, the CLI returns
2 and prints a fixed database diagnostic plus the existing run/report location when
artifact scanning permits it. Repeat stops, prints its completed subset and attempts
to save that subset independently. A failed metadata write never counts as a
successful policy application; blocked artifacts expose no report/share location.

Both list and release print the latest saved repeat, target, time, pass rate and
individual classifications. A qualifying trial group automatically releases a quarantine that
was present at the start of the group and resets the streak. Every outcome in the first and final
pass-rate denominators must pass, and the final denominator must reach `minimumPassedTrials`
(default 3). This applies to overdue quarantines and legacy quarantines without an entry
receipt. The pass count can indicate improved reliability while the underlying cause remains.
`quarantine release`
applies the same check to a named trial group and records an optional `--reason`.
See [quarantine audit and policy](results.md#audit-quarantine-releases).
There is no dashboard mutation UI in the read-only QA Studio,
and `--remote --repeat` is rejected: remote run only queues a batch.

## Validation

```bash
pnpm --filter @corvo/qa-engine exec vitest run src/flow-status.test.ts --maxWorkers=2
pnpm --filter @corvo/qa exec vitest run src/db/flow-status.test.ts src/repeat-command.test.ts src/worker/queue.test.ts src/worker/result-notifications.test.ts src/worker/execution.test.ts --maxWorkers=2
```

The new database suite requires local Docker PostgreSQL rather than silently
skipping. Transports, stages and agents are fake; no E2B/GCP/GCS/Secret Manager,
staging connection or real credential files are used. Cloud delivery and real
flaky-flow acceptance remain operator-run after assembly.

Entry notices allow labels of 1–96 ASCII letters (either case), digits, underscores,
spaces, dots and hyphens, starting with a letter, digit or underscore. Names such as
`checkout.v2` and `QA Team` remain readable. Scheme-bearing URLs (such as `https://`),
segments starting with `www.`, query syntax, mentions, credential prefixes, JWT/AWS key
shapes and opaque strings with 32 or more consecutive token characters use fixed
`flow`/`owner` labels. Ordinary domains such as `docs.example.test` and `www-example.test`
are not blocked as URLs; they remain readable unless another rule matches. AWS key
shapes and `www.` are also detected after public text separated by spaces, hyphens,
underscores or dots
(for example, `QA AKIA0123456789ABCDEF`, `QA-www.example.test` and `QA_www.example.test`).
The same rules apply to both flow and owner labels; ordinary dots remain allowed.
AWS key recognition requires the whole key to have start/end or separator boundaries.
Glued names such as `QAAKIA0123456789ABCDEF` / `AKIA0123456789ABCDEFprod` and split keys
such as `AKIA0123 456789ABCDEF` are not recognized as AWS keys and remain readable unless
another rule matches.
Some public names also fall back: `secret-santa` and `Token Team` contain a blocked
credential word, while `checkout_with_saved_cards_and_coupons` has at least 32 consecutive
token characters (letters, digits, underscores or hyphens, without dots or spaces).
Prefer public names such as `gift.santa`, `QA Team` or `checkout.saved.cards.and.coupons`.
This is a conservative label filter, not a general secret detector. Never put secrets
in flow/owner configuration; use public names. Only UUID and `run_<uuid>` run IDs are
shown (case insensitive).
Other IDs use `run`. Raw metadata remains in PostgreSQL. Mentions stay disabled.
Cancellation returns nonzero even for quarantined flows and the final repeat iteration;
cleanup completes and recorded iterations, including cancellation, are saved.

## Deployment acceptance (operator required)

H81=A validation here uses only local Docker PostgreSQL and fake adapters. Before
deployment, the operator must fill in actual results below; all rows remain pending.

| Required check                                                                                                                                                        | Actual result / owner evidence |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Stop submissions, drain/reconcile executions, confirm all old execution and notification workers stopped; coordinate PR 1259 rollout                                  | Pending operator               |
| Recheck latest journal after issue 1054 / other migration merges; regenerate/renumber if necessary and test upgrade from the deployed version (currently 0012 → 0013) | Pending operator               |
| Runtime role has SELECT/INSERT/UPDATE on flow_statuses, flow_results, quarantine_notifications                                                                        | Pending operator               |
| A real flaky flow enters on the third logical execution; raw results stay available and blocking/result notices are suppressed                                        | Pending operator               |
| Trusted flow owner configured; designated owner receives one entry in real #qa; verify unassigned behavior separately and fix missing ownership before acceptance     | Pending operator               |
| Repeat/release and delivery retry/abandonment diagnostics verified in the assembled runtime                                                                           | Pending operator               |

No real #qa, cloud grants or production/staging acceptance is claimed by fake tests.
