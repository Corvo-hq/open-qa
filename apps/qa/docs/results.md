# Traceable QA results

## Define release criteria

Place the criteria in the suite's `_suite.yaml`. A criterion ID is unique within that suite.
`source` is optional reference text. open-qa stores it verbatim and never fetches it.
Studio and other consumers must render it as plain text, with automatic linking disabled.

```yaml
# checkout/_suite.yaml
acceptance:
  - id: reserve
    text: A signed-in customer can reserve the last available seat.
    source: https://example.test/spec/checkout#reservations
  - id: release
    text: Canceling a reservation makes the seat available to the next customer.
```

In a flow in that suite, add the IDs it covers to the top-level `covers` list.
Validation rejects unknown IDs. A nested `_suite.yaml` establishes its own acceptance scope.
The judge receives the full text of the criteria listed by the flow, alongside the run evidence.

```yaml
# Top-level fields in checkout/reserve.flow.yaml
covers: [reserve]
traceability:
  caseId: reserve-last-seat
  risk: high
  owner: Checkout
```

Each `traceability` field is optional. Keep explicit case IDs unique within the project.
An explicit ID preserves identity across flow renames. Device, target and invocation parameters
remain attributes of executions of the same case.

## Attach invocation context

Use `open-qa run --run-context context.json` with the usual flow and target options
for either local or remote execution. HTTP clients can pass the same object as
`runContext` on [batch submission](server-api.md). Every field is optional.

```json
{
  "device": "mobile",
  "ci": {
    "pipeline": "release",
    "task": "checkout-qa",
    "runId": "42",
    "runUrl": "https://ci.example.test/runs/42"
  },
  "build": { "id": "build-42", "url": "https://ci.example.test/builds/42" },
  "correlation": {
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "spanId": "00f067aa0ba902b7",
    "requestId": "qa-42"
  },
  "productPr": {
    "url": "https://code.example.test/product/pull/42",
    "base": "main",
    "head": "checkout-change",
    "revision": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  },
  "qa": { "issue": "https://tracker.example.test/qa/16" },
  "defects": [{ "url": "https://tracker.example.test/defect/12", "acceptance": ["reserve"] }]
}
```

Invocation URLs support HTTP(S) without embedded credentials, queries or fragments.
`productPr` identifies a PR produced by the product under test. The independent
`qa.issue` and `qa.pr` fields refer to QA work. Caller-supplied confirmed defects
are associated with the specified IDs when the flow covers them. Reviewer findings
are recorded independently, with the actor, step, severity, event references and
attachment paths available for that attempt. Use run context for shareable run labels and references.

## Export and inspect results

```sh
open-qa export <run-id> --format ctrf > ctrf.json
open-qa export <batch-id> --batch --format ctrf --root .qa > ctrf.json
open-qa export <batch-id> --batch --postgres --project <project-id> > ctrf.json
```

A run ID selects its execution and retry history. A batch ID selects all executions in that
batch. PostgreSQL export reads the chosen project using `QA_DATABASE_URL` and accepts
`QA_PROJECT_ID` as the default project. Local export uses `.qa` by default and accepts
`--project` to identify legacy cases whose project is unknown. The reusable
`buildCtrfReport` and `selectReportAttempts` functions are exported from `@open-qa/qa/results`
for integrations with their own attempt reader.

The persisted schema is `metadata.resultTrace` version 2, exported as
`resultTraceSchema` from the engine protocol. The engine writes result details to the existing
run metadata. Version 2 adds optional per-image verification to evidence references. Use `readResultTrace` to read both v1 and v2 records. The extension identifies missing, invalid or
unsupported metadata, uses recorded legacy fields where available and emits null for unknown values.

PostgreSQL creates queued runs using the flow key as the case ID suffix. When a run stops
before the worker loads its definition, CTRF can fill in its case ID from prepared attempts
for the same project, batch and flow. All available definitions in that scope must agree.
The flow-key ID remains when no definition is available or the definitions disagree.
The export preserves the stored timing, coverage and case revision. Consumers exporting
one execution can pass related records as `relatedAttempts` for identity lookup.

| Identity                                      | Meaning                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `caseId`                                      | Project-scoped identity derived from `traceability.caseId` or the flow key.                                                                                  |
| `caseRevision`                                | SHA-256 of the flow source, when recorded. Suite source and revision are separate.                                                                           |
| `executionId`                                 | Derived from the first attempt ID. A retry shares that execution ID.                                                                                         |
| `attemptId`, `retryOf`, `attempt`             | Stored run ID, preceding attempt ID, and ordinal in the execution.                                                                                           |
| `trial.groupId`, `trial.index`, `trial.count` | Independent executions produced by `run --repeat`. The group ID is `trial:<batchId>:<caseId>`; retries keep their trial.                                     |
| `batchId`                                     | Invocation group for flows, trials and their retries.                                                                                                        |
| `parameterFingerprint`                        | Versioned SHA-256 of the recorded runtime, model access, placement, agent placement, headed mode, level, device, persona override and replay policy.         |
| `environmentFingerprint`                      | Versioned SHA-256 of the recorded target identity, revision, commit and applicable environment details such as origin, definition digests and tool versions. |

Each CTRF test represents one execution. The last attempt determines its CTRF status.
The CLI and worker allow up to one automatic retry per execution, with attempt ordinals 1
and 2 under the same execution ID. Each `--repeat` trial starts a new execution.
An attempt whose events could not all be stored still finishes, as an error whose reason
ends with `Event log incomplete: <store error>`, and is not retried. Its stored events stop
before the failed write.
The case component lets consumers identify one trial group using its ID alone.
Older results with `trial:<batchId>` stay readable.
A recovered execution preserves the earlier raw verdict, reason, recorded timing and evidence
in `retryAttempts`. The report marks a failed-then-passed execution flaky when both attempts
have the same known target revision, target, case revision and parameter fingerprint.
`results.summary.extra.openQa.uniqueCases` counts distinct known case IDs.

| open-qa outcome                 | CTRF status | AC contribution |
| ------------------------------- | ----------- | --------------- |
| Passed                          | `passed`    | Passed          |
| Failed                          | `failed`    | Failed          |
| Expected failure (raw failed)   | `other`     | Failed          |
| Blocked                         | `other`     | Blocked         |
| Skipped                         | `skipped`   | Unexecuted      |
| Never started or unfinished     | `pending`   | Unexecuted      |
| Error, inconclusive or canceled | `other`     | Unexecuted      |

The persisted `skipped`, `not-run` and `expected-failure` outcomes are reserved for
future producers. Export already derives `not-run` when a trace records `started: false`.

The `extra.openQa` extension retains raw verdict and reason, timing in Unix milliseconds
and elapsed milliseconds, invocation context, and available actor, view, step and event sequence
references. For a pending run, start and elapsed timing in the extension may be null. CTRF's
required duration is zero when elapsed time is unknown. When the queue overrides an engine
result, `engineResult` preserves the original engine verdict and reason.

CTRF attachments contain MIME type, SHA-256 and a path relative to the evidence root
(`runs/<attempt-id>/…`) for files recorded in a passing artifact scan receipt. Export
does not include file contents, generate signed URLs or publish attachments. Preserve the run
directory layout or resolve paths against the authorized artifact host when sharing evidence.

The report lists every recorded suite criterion in `extra.openQa.acceptance`, including any
criterion with zero covering flows (`uncovered`). Studio shows the same recorded suite
criteria in run detail and uses the selected run's batch, when available. For each criterion,
the terminal attempts are evaluated in the order failed, blocked, unexecuted, passed. A pass
requires an execution of every declared covering flow and a pass in each terminal execution
in scope. Per-attempt reasons and owners are included where recorded. Eligibility is scoped
by suite source and revision. A worker that stops before loading the definition has no suite
snapshot of its own.

## Read repeat history

```sh
open-qa trial list --root .qa --flow checkout.reserve
open-qa trial show '<trial-group-id>' --root .qa
open-qa trial show '<trial-group-id>' --postgres --project '<project-id>'
```

`run --repeat N` writes a group before execution. The group keeps the planned count,
flow revision, target, invocation parameters and available tool versions. Receipts link each
trial to its first and final attempts and capture the available browser version, viewport,
device, stage image and runtime. A second repeat creates its own group. A stopped invocation
can leave a partial group with pending attempts and unstarted trials. Older `latestRepeat`
summaries remain readable in the quarantine listing. Trial history begins with this release.

The first rate uses the first attempt of each trial. The final rate uses the selected outcome
after retries. Each rate shows passed trials divided by its own eligible sample count.
Passed, failed, expected failure, blocked, error and inconclusive outcomes count toward the
denominator. Canceled, skipped, pending and unstarted outcomes are displayed separately.
For example, a first-attempt pass, a failure recovered by retry, a blocked trial and a canceled
trial give first and final rates of 1/3 and 2/3.

The interval is a two-sided 95% Wilson score interval, conditional on independent trials under
comparable recorded conditions. The interval is unavailable at zero eligible trials and is
suppressed for observed differences in environment or when `run --dependent-trials` is set.
Provider deployment IDs and image fallback are recorded for inspection and excluded from
the comparability check.
Use that flag when trials share mutable fixtures or product state that could affect later outcomes.

## Review judge decisions and costs

```sh
open-qa judge review '<attempt-id>' '<event-seq>' --root .qa \
  --verdict passed --reason 'Confirmed the product outcome in the recorded response'
```

Use `--postgres --project '<project-id>'` to review a PostgreSQL attempt. Set `judgeReviewers`
in the QA configuration to authorize the OS accounts that can append reviews. A review stores
the actor, host, timestamp, verdict and reason against an existing judge event. PostgreSQL
review receipts also record the connection's `session_user`. CTRF retains
the model's original verdict and the review history next to the latest human verdict.
Human review leaves the run's recorded outcome, original evidence and release statistics intact.

The conductor records the HTTP and database expectations before model judgment. A failed
deterministic expectation blocks the model from overriding it. An inconclusive model judgment,
a conflicting outcome or an incomplete independent review can flag a judgment for human review.
The audit records the independent review's own status and agent failure classification.
Fixture-based judge error rates and evaluation by role are tracked in
[Corvo #1052](https://github.com/casdoc/Corvo/issues/1052).

The report and CTRF extension present usage by main, heal, judge, reviewer and classifier.
They include available resolved model details, seed support, prompt or rubric identifiers,
token counts and billing evidence. Prompt hashes cover the fixed instructions.
The classifier hash excludes the available category IDs and descriptions. The
audit records the taxonomy version separately. Expanded prompts and credential
values are excluded.

An integer seed is the value reported by the adapter. `unsupported` means the
execution adapter has no seed control, as with the Claude Code, Codex and native Pi
adapters. `unknown` means the adapter could not establish the effective seed or seed
support, as with a LiteLLM response that lacks that information.

The known dollar amount can be a partial subtotal. The audit flags unavailable
usage or costs, including subscription billing.
`e2bMinutes` appears only when the executor reports an E2B measurement.

## Audit quarantine releases

Configure the policy in the QA configuration. `releaseActors` applies only to manual release
and is empty by default. Automatic release uses the policy, including `minimumPassedTrials`,
from the QA configuration on the machine running `run --repeat`.
The CLI supplies the self-declared actor from its OS account and records its hostname.
PostgreSQL receipts also record the connection's `session_user`. Database credentials define
the trust boundary for PostgreSQL operations. The local configuration supplies the actor
allowlists and the policy. Restrict database credentials, configuration and local run directory
write access to trusted operators.

Append-only triggers reject row updates and deletes on PostgreSQL audit tables.
Database roles with `TRUNCATE` or permission to disable triggers can bypass these
protections. Reserve those privileges for trusted database maintenance roles.

```yaml
judgeReviewers: [qa-operator]
quarantine:
  flakyStreak: 3
  expiresAfterHours: 720
  evidenceMaxAgeHours: 168
  minimumPassedTrials: 3
  releaseActors: [qa-operator]
  flows:
    checkout.reserve:
      owner: Checkout
      reason: Reservation confirmation is intermittent
      fixIssue: https://tracker.example.test/qa/16
```

```sh
open-qa quarantine list --root .qa --flow checkout.reserve
open-qa run .qa/flows/checkout.reserve.flow.yaml --root .qa --repeat 3
open-qa quarantine release checkout.reserve --root .qa --generation 1 \
  --group '<trial-group-id>'
```

With PostgreSQL configured, `run --repeat` automatically checks for release if the flow
was already quarantined when the trial group started. A complete, recent and comparable
trial group must match the current quarantine generation and flow revision. When an entry
exists, its case and target must also match. Every outcome in the first and final pass-rate
denominators must pass, and the final denominator must reach `minimumPassedTrials`
(default 3). The trial outcomes measure observed reliability. Verifying a root-cause fix
requires separate evidence.
`quarantine release` manually runs the same checks. An authorized actor supplies the generation
and group ID, with an optional `--reason`.

PostgreSQL saves the approval or denial and applies an approved release in one transaction.
The receipt references the trial group and records the mode, evaluated conditions and both
policy snapshots when available. The flaky streak threshold, expiration window, trial evidence
age limit and minimum pass count must match the group's policy. PostgreSQL supplies the clock
for entry, release decisions, judge review receipts and trial evidence timestamps.

`expiresAfterHours` marks a quarantine overdue and leaves it eligible for release. The list
shows current overdue quarantines. Offline HTML and local CTRF record overdue status at run
completion. PostgreSQL CTRF reports the current overdue state of flows in the export. The
CTRF CI summary lists overdue flows as `results.summary.extra.openQa.quarantineOverdue`
with their deadline in epoch milliseconds. The GitHub commit status summary also shows the
overdue count for quarantined flows in the batch. Legacy quarantines without an entry receipt follow
the same repeat rule. Their decisions record `legacy: true` and `conditions.entry: null`.
Use generation `0` for manual release when the list shows `0`. Quarantined outcomes and
affected acceptance criteria remain in the CI export.

## Standards

CTRF is pinned to [CTRF 0.3.0](https://github.com/ctrf-io/ctrf/tree/v0.3.0).
Tests validate the report against its versioned JSON Schema.

- `metadata.resultTrace.schemaVersion` versions the persisted trace. Its schema is strict.
  Bump the version for schema changes, including added optional fields and enum values,
  and retain compatibility with earlier traces in the reader.
- `extra.openQa.schemaVersion` versions the CTRF extension independently. Bump it when
  the extension contract changes. Version 2 adds trial summaries, attempt audits and
  judge reviews alongside the version 1 fields. Version 3 adds per-image verification to PNG attachments. Readers can encounter exports in all three versions.
- CTRF's `specVersion` follows the pinned upstream schema. The npm release train
  version is independent of all three schema versions.

The reference mapping for an integration that emits OpenTelemetry uses
[Semantic Conventions v1.45.0](https://github.com/open-telemetry/semantic-conventions/tree/v1.45.0/docs/registry/attributes).
These test and CI attributes are development-stage conventions. Report field names are
defined by the open-qa and CTRF schemas.

| Result field                                     | OpenTelemetry reference                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Flow name and suite source                       | `test.case.name`, `test.suite.name`                                                                                             |
| Passed and failed                                | `test.case.result.status` values `pass` and `fail`                                                                              |
| CI pipeline name and task name                   | `cicd.pipeline.name`, `cicd.pipeline.task.name`                                                                                 |
| CI run ID and URL                                | `cicd.pipeline.run.id`, `cicd.pipeline.run.url.full`                                                                            |
| `correlation.trace_id` and `correlation.span_id` | [OTel log trace context](https://opentelemetry.io/docs/specs/otel/logs/data-model/#trace-context-fields) `TraceId` and `SpanId` |
| `correlation.request_id`                         | Application-supplied request reference                                                                                          |

Importers can use the explicit correlation IDs. Missing IDs remain null. open-qa does not
infer causality from timestamps or emit telemetry as part of export.
