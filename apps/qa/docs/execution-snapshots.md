# Execution snapshot v6

> Framework reads neutral names only. Convert old consumer data before upgrading; see the [cutover contract](open-qa-compatibility.md).

New CLI runs store v6 `run.metadata.executionSnapshot` in `runs/<id>/run.json`.
The shared reader also accepts original strict v1 snapshots without `target.revision`
and v2 snapshots with optional `target.revision`. V3 adds independent agent placement
and env model access. V4 adds optional `effective.budget.usd`. V5 adds
`declared.heal` (runtime, model and modelAccess); original strict v1–v4 shapes
remain readable and unchanged.
The schema and reader are exported from `@corvo/qa-engine` and its browser-safe
`/protocol` entry point. Reports embed only the reader's safe projection.
No Studio application is required.

## Project configuration

Set `projectId` once in `.qa/config.yaml`, commit it and preserve it across
restarts, worktrees and renames. It is an opaque project identity, independent of
names, slugs and filesystem paths. New projects must explicitly choose a stable
ID (for example a UUID); `run` refuses a missing ID before provisioning and never
creates or writes one implicitly. Letters, digits, underscores and hyphens are
accepted, with an alphanumeric first character and at most 128 characters.
Validation of standalone flow definitions remains compatible with configurations
without project identity; executing a run requires it.

```yaml
projectId: c7fced1c-f663-44d8-bd67-06a2ebbb4835
timeZone: Asia/Taipei
targets:
  local:
    url: http://localhost:3000
    allow: [localhost]
```

`timeZone` accepts an IANA time zone. Without it the CLI records its machine time
zone; if unavailable it records UTC with `source: fallback`. The recorded value
is independent of browser locale. Durations and replay times remain milliseconds.

## Stored contract

All versions use strict object allowlists. No raw config, flow, prompt, hook parameters,
resource values, env values, login files or tokens are copied. SHA-256 revisions
identify definition files only; credentials and env values are never hashed.
Known private env values of at least eight characters, selected system credentials
and the explicit subscription token are redacted from free text: target names,
origins, allowed hosts, definition source paths and the v5 declared heal model.
Explicit subscription tokens and selected system credentials are masked at every
length. Arbitrary shorter env values are excluded from both snapshot and
conductor-event masking: flags such as `1` or aliases such as `x` otherwise corrupt
public schema vocabulary. This means an unclassified env value shorter than eight
characters is not a masking guarantee; keep secrets out of public configuration
and page content.

Keys, enums, hashes, commits and package versions are never rewritten. A sensitive
target origin becomes `null`. Public project identity and time zone are checked
against the same secret list; a match fails with a fixed diagnostic rather than
persisting an invalid identity. No raw env object is ever copied.

Any field addition or removal, including nested fields, must increment
`schemaVersion`. Strict v1 readers intentionally reject extra fields; changing the
version makes older readers report `unsupported` safely.

| Field           | Meaning                                                                                                                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | `6` for new writes; original `1`–`5` remain readable                                                                                                                                                           |
| `capturedAt`    | Attempt start, Unix milliseconds                                                                                                                                                                               |
| `projectId`     | Persistent config identity                                                                                                                                                                                     |
| `timeZone`      | `{ value, source: config \| machine \| fallback }`                                                                                                                                                             |
| `definitions`   | `flow`, nearest `suite`, `config`: relative `source` and SHA-256 of the exact bytes read by the loader; absent suite/config is `null`                                                                          |
| `target`        | Selected name, origin (no path/userinfo/query/fragment), allowed hosts, access category, effective production restriction; v2 adds optional immutable Git SHA `revision`                                       |
| `effective`     | Merged prod/tier/budget/record values (v4 adds optional budget USD), CLI retries, pixel override (`null` means per-step levels), headed flag                                                                   |
| `declared`      | Selected runtime, modelAccess (`login` or `env`), stage placement, independent `agentAt` (`host` or `stage`), v6 records surfaces used by the resolved flow and CLI-supported recording/levels; v5 adds `heal` |
| `observed`      | Successfully started runtime, modelAccess category, credential source category and provisioned placement; unavailable measurements are `null`                                                                  |
| `versions`      | CLI/engine package versions, Node version, checkout commit and dirty state; non-Git roots have `null` commit/dirty                                                                                             |
| `environment`   | Subscription-token and Cloudflare credential presence (`set`/`missing`/`unknown`), never values                                                                                                                |

In v6, `declared.capabilities.surfaces` records the surfaces used by the resolved
flow. Recording and levels describe the implementation's supported local
capabilities; none of these fields proves a successful run. The current stage protocol does not report
observed capabilities, so `observed.capabilities` stays `null`. Runtime IDs outside
the known runtime vocabulary stay `null`; the scripted test adapter is recognized
for fixtures. `modelAccess: login` describes the subscription policy, while
`credentialSource` distinguishes the explicit subscription token from local login.
V3 also supports `modelAccess: env` with `credentialSource: model-env`.
These categories do not expose the actual credential transport or contents.

For [the shared reader contract in #1205](../../../ARCHITECTURE.md),
only placement (returned by provision) and credentialSource (resolved access mode)
come from runtime boundary results. The runtime name is the selected adapter ID
after `start` succeeds, and modelAccess is the configured subscription policy;
neither is an independent runtime measurement or evidence of a conflict check.
Consumers must preserve that distinction. Independently reported runtime identity,
access mode and capabilities require a future runtime/stage protocol change.

`environment.subscriptionToken` is `unknown` for Codex, which does not consume the
Claude token. Cloudflare presence is evaluated only for a Cloudflare target;
otherwise it is `unknown`, even if credentials exist. Applicable credentials are
`set` or `missing`; presence never implies login or connectivity health.

CLI and engine package versions currently both use `0.0.0`, so they do not identify
a source revision. Use commit plus dirty state for provenance; a dirty checkout
cannot be reproduced from its commit alone. Missing, unreadable or malformed
package manifests yield `unknown` without blocking execution (including outside
the monorepo). Non-Git roots have `null` commit and dirty state.

The initial snapshot is saved at run creation. Execution observations are committed
atomically with the result through `FinishRun.executionObservation`; the store
merges them into the existing snapshot through the pure shared
`withExecutionObservation(metadata, observation)` helper. File and memory stores
use the same merge rule, retaining other metadata and rejecting absent, invalid or
unsupported snapshots. Failed startup retains `null` measurements.
Each retry starts with fresh observations. After finishing, store mutations are
rejected. Later config edits, removed definitions, different time zones and process
restarts do not change the persisted snapshot.

## Reading old and future runs

```ts
import { readExecutionSnapshot } from "@corvo/qa-engine/protocol";
const result = readExecutionSnapshot(run.metadata?.executionSnapshot);
```

The discriminated result is one of:

- `recorded`: validated, detached `snapshot` v1–v6, preserving its original version.
- `not-recorded`: label `Not recorded`; no snapshot existed. Never reconstruct it from current files.
- `unsupported`: numeric `schemaVersion` and label `Unsupported snapshot version`; no unknown fields are forwarded.
- `invalid`: label `Invalid execution snapshot`; no input values or parser errors are forwarded.

Old `run.json` files and event-only reports remain readable. The offline export
embeds this result at `executionSnapshot` in its JSON payload, without adding UI.
Future Studio consumers should use the same reader and show the recorded label
when a snapshot is absent, unsupported or invalid.
New writers always emit v6, including when no target revision is configured. Older
readers report v6 as unsupported rather than invalid v1–v5. Observation merging
preserves each recorded version; old snapshots are never silently upgraded.
V6 writes `web` in declared/observed capabilities. V1–v5 still require `web`;
observation merging maps to the stored version without rewriting its schema.

## Verification

```bash
pnpm --filter @corvo/qa-engine test execution-snapshot.test.ts
pnpm --filter @corvo/qa test execution-snapshot.test.ts run-command.test.ts adapters/file-run-store.test.ts report/generate.test.ts
```

These fixtures cover round trips, config edits and restart identity, missing
projectId before provisioning, per-attempt observations, secret sentinel exclusion
from snapshots/logs/exports, short env flags, applicable credential presence,
package-version fallback, shared observation merging, invalid new writes and
legacy/future reader states.
They use local fake runtimes and credentials and require no staging access.

新 v6 的 declared surfaces 來自已解析 execution plan 的 views，完整支援 web、telegram、discord、email、testapp、desktop；不再硬編碼只有前三種。這是宣告的使用範圍，不代表所有 adapter 已在此 run 實際連線成功；observed 另外保存。v1–v5 形狀不擴張。
