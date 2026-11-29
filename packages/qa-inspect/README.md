# @corvo/qa-inspect

Shared QA run projections for Studio and offline reports. This JIT TypeScript
package has no build step, HTTP server or environment configuration.

## Browser-safe projection

```ts
import { projectRun } from "@corvo/qa-inspect";

const run = projectRun(events, { verdict: storedVerdict });
console.log(run.status.word, run.initialTime);
```

Render `status`: terminal results beat phases, conflicting results produce
Data inconsistent and a null `verdict`. Unknown values and incomplete data remain
visible. Only callers with trusted liveness information may set `live: true`.
Steps keep actors and attempts separate in a single event scan. Start (`seek`),
`end` and `failure` use run-relative milliseconds; absent times stay null.

## Server reader

```ts
import { FileRunReader, ReplayReader } from "@corvo/qa-inspect/server";

const reader = new FileRunReader(qaRoot);
const { runs, skipped, nextCursor } = await reader.listRuns({ limit: 20 });
const run = await reader.readRun(runId);
const page = await reader.readEvents(runId, { limit: 200, afterSeq: 0 });
const replay = new ReplayReader(qaRoot, `runs/${runId}/stage/`);
const manifest = await replay.manifest();
```

`FileRunReader` reads `runs/<id>/run.json` and validates only the committed
`eventIndex` prefix in `events.ndjson`, ignoring uncommitted tails. Pages hold up
to 1,000 events; both pages and full projections reject prefixes over 64 MiB.
Listing scans metadata without recordings, returns stable cursors and reports the
total number of skipped entries for the scan. Direct reads fail with safe errors.
Metadata exposes only allowlisted fields and validated execution snapshot states.
Legacy runs without `eventIndex` are rejected; only the CLI's offline report keeps
a whole-log compatibility fallback, documented in the [manual](../../apps/qa/docs/manual.md#run-頁面).

Replay manifest and selected view indices are cached for one reader's lifetime.
Create a new reader to refresh; a block call loads only its requested chunk and
checks hashes, byte counts and decompression limits. Pass the configured QA root
with a `runs/<id>/stage/` prefix to keep run and stage directories inside its
symlink checks. `ReplayReader(stageDirectory)` instead trusts that stage root.

The configured root is trusted and its successful canonicalization is cached per
artifact reader; failed resolutions are retried on the next call.
Symlinks at or above it are allowed. Paths below it reject traversal and symlinks,
including intermediate directories. Callers own permissions and must prevent
concurrent untrusted directory replacement; these checks are not an OS sandbox.

Event DTOs preserve recorded payloads. Authorization and masking before exposing
old events over HTTP belong to Studio's API boundary and
[issue 1040](../../ARCHITECTURE.md).
Known-secret masking at write time is not a substitute for that boundary.

See [AGENTS.md](../../ARCHITECTURE.md) for dependency boundaries and verification commands.
