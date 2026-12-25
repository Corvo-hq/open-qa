# @corvo/qa-engine

> Framework only reads `web`, `app-user`/`appUser` and `product-bug`; convert old consumer data before upgrading.

Pure QA domain ports. No filesystem, network, process, browser or vendor SDK work occurs here.

| JIT export                  | Contents                                                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@corvo/qa-engine`          | Executor, StageHandle, AgentRuntime, AgentSession, CredentialResolver, StageClient, RunStore, ArtifactStore, LeasePool, Judge, Notifier, Clock, IdGen, HookRunner; `runFlow` and the agent brief builders |
| `@corvo/qa-engine/protocol` | Zod schemas and inferred types for run events, control requests/responses, tool results, model access and rrweb envelopes                                                                                 |
| `@corvo/qa-engine/testing`  | FakeExecutor, ScriptedRuntime, FakeStage, MemoryRunStore, FakeClock and port contract functions                                                                                                           |

## Flow compilation

`compile(flow: FlowSpec, source?: CompileSource): ExecutionPlan` is synchronous and
deterministic. It copies and validates its input with `flowSchema`, then checks
execution restrictions. It reads no files, environment variables, clocks or random
values, and does not resolve `{{…}}` variables. `parseFlow` should merge config,
suite and flow defaults before compilation.

The plan retains flow identity, story, budget, tags, recording configuration and
view definitions. Each actor has a lane containing its normalized actor spec,
view names and ordered steps. A flow needs at least one user actor (omitted `kind`
means `user`) and may have several, plus any system actors. Omitted `count` becomes
`1`; user `count: N` (integer 1–20) expands to `<actor>-1` through `<actor>-N`, with independent lanes, leases and sessions. System counts above one and plain multi-actor steps are not supported yet.
`together: [alice, bob]` expands into `<step-id>/<actor>` steps and one barrier
under the original step ID. Each expanded step carries `barrier`; the barrier
records its actors and expanded step IDs in `after`. Generated IDs must not
collide with explicit IDs. Each participant needs `do` (shared text or an exact
actor-to-text map); `actor`, system actors and `run` are rejected in together.
Following steps in each participating lane wait for the barrier, and explicit
`after` can name its original ID. With one user actor an omitted step actor means that user;
with several, every step names its actor. A single-entry `do` map selects its actor.
A step that uses `run` or selects a system actor fails compilation, because the
conductor does not run either yet.

Counted steps receive IDs `<original-id>-<expanded-actor>`. Same-group `after` and signal references select the matching instance; cross-group `after` waits for all instances. Same-group `{{vars.<actor>.name}}` references throughout cloned step values are also rebound to each instance. Cross-group signals and variable references to an unexpanded counted group are ambiguous and rejected; explicit instance names are allowed. Generated names cannot collide with existing actors or steps. Counted actor leases must use typed resource kinds, not legacy names, to avoid sharing identity. Original step source indexes are preserved for diagnostics and reports.

Every step depends on the previous step of its own lane, plus its explicit `after`
references, which may name another lane's step, even one later in the file. Lanes
are otherwise independent and run in parallel: a step that must follow another
lane's step says so with `after`. A forward `after` within one lane, or any `after` that
closes a loop across lanes (`dependency cycle a1 -> b1 -> a1`), fails compilation.
A string `wait_for` names a signal as `<actor>.<signal>`, where the actor is a user
actor; any other string fails compilation. `save` needs `do`, since the agent saves the values. Explicit IDs are preserved; missing IDs become `step-N`, with
underscores appended when needed to avoid collisions with explicit IDs. Missing
`level`, `expect` and `save` become `hybrid`, `[]` and `{}`. Omitted hooks,
`expectAlways`, tags and recording arrays become `[]`.

Flow `ExpectSpec` (`{ "web.url": { matches: "/changelog" } }`) becomes the shared
protocol `Condition` (`{ type: "web.url", matches: "/changelog", view: "web" }`).
The compiler imports `Condition` from `./protocol`; it does not define a second
protocol or rename either schema. Conversion covers step `expect`, condition
`wait_for` and flow `expect_always`. Parameters, including duration strings and
unresolved variables, retain their meaning; undefined optional parameters are
omitted from JSON conditions. If exactly one actor view matches the condition's
surface, its name fills an omitted `view`; otherwise `view` remains unspecified
for the adapter to resolve. Omitted actor views use owned views, plus unowned
views for the user. Explicit actor view lists replace this inference.

`expectations` lists each step's conditions and optional judge; `expectAlways`
holds conditions for the whole run without binding an implicit view to the first lane. At each completed step boundary, the conductor checks them after local expectations, including when a local expectation fails. Implicit page conditions expand to every matching view of the current lane. Failed, interrupted or timed-out agent turns do not perform post-step checks. Each result records the step ID, so the first failed boundary is visible in reports. Step `waitFor` retains a signal name or a
converted condition. `hooks.setup` and `hooks.teardown` retain hook order and JSON
parameters. The conductor is responsible for executing them and enforcing
timeouts; compilation executes nothing.

`prod: safe` rejects program flows, every step `run`, setup hook and teardown hook: schema v2 has no
read-only declaration for opaque calls, so the compiler cannot prove that any is
safe. This includes `testapp.break(...)`. Natural language `do` steps remain
allowed; compilation is not a runtime permission boundary.
The compiler does not inspect SQL in `db.*` expectations or URLs in `http.*`
expectations. Runtime adapters must enforce read-only database access and HTTP
permissions, including for `wait_for` and `expect_always`; a successful
`prod: safe` compilation alone does not guarantee that these checks are safe.

`CompileError.issues` contains schema-compatible `{ path, message }` entries.
Messages use `file:line:col path: message` and English. Pass a caller-owned
`{ file, position(path) }` source map to obtain YAML/TypeScript locations; without
one, the prefix is `<flow>:1:1`. The compiler reuses schema checks for missing
actors/views/step IDs and rejects dependency cycles before execution.

`stepHash` is lowercase SHA-256 of canonical, sorted-key JSON containing the flow
version, normalized step, actor spec, applicable views and always expectations.
Only the hash normalizes prose (`do`, `judge`) by collapsing
whitespace and folding full-width punctuation; the plan preserves the original
text, including line breaks and indentation. Exact condition values, `run` expressions and save values remain
unchanged: whitespace inside a URL, matcher or quoted expression can be meaningful.
IDs, source indexes and dependencies are scheduling metadata and do not enter the
hash. Changing prose meaning, expectations, actor context, used view configuration,
execution settings or flow version invalidates the hash. Unused views do not.

Run this demo from the repository root to print the changelog execution plan's
lanes, dependencies and conditions:

```bash
pnpm --filter @corvo/qa exec tsx -e 'import { compile } from "@corvo/qa-engine"; import { loadFlow } from "./src/flow-loader.ts"; loadFlow("fixtures/flows/changelog.flow.yaml", "fixtures/flows").then(flow => { const { key, lanes, barriers } = compile(flow); console.log(JSON.stringify({ key, lanes: lanes.map(({ actor, steps }) => ({ actor, steps: steps.map(({ id, after, expect }) => ({ id, after, expect })) })), barriers }, null, 2)); });'
```

Expected output:

```json
{
  "key": "public-site.changelog",
  "lanes": [
    {
      "actor": "visitor",
      "steps": [
        {
          "id": "step-1",
          "after": [],
          "expect": [{ "type": "web.url", "matches": "/changelog", "view": "web" }]
        },
        {
          "id": "step-2",
          "after": ["step-1"],
          "expect": [{ "type": "web.images_loaded", "view": "web" }]
        }
      ]
    }
  ],
  "barriers": []
}
```

For the complete plan including hashes, print `compile(flow)` directly. Full
snapshot for changelog, plus the expected rejections of group-binding's plain
multi-actor step and single-alert's system `run` step, live beside `apps/qa/src/flow-compile.test.ts`:

```bash
pnpm --filter @corvo/qa exec vitest run src/flow-compile.test.ts
pnpm --filter @corvo/qa-engine exec vitest run src/compile.test.ts
```

The schema-only `open-qa validate` command is unchanged; connecting compilation
to CLI validation/lint is a separate task.

## Events and control API

`events.ndjson` is append-only: one serialized `RunEvent` per line. The stage assigns `seq` starting at 1, strictly increasing within a run. `t` is elapsed stage time in milliseconds, nondecreasing. `StageClient.events(afterSeq, signal)` returns only events with `seq > afterSeq`. A network adapter may continue listening; `FakeStage` returns a finite snapshot of the current history for deterministic tests. `RunStore.appendEvents` is atomic, requires strictly increasing sequence numbers and nondecreasing timestamps, and rejects writes after finishing a run.

The issue example validates without changing its fields:

```ts
import { runEventSchema } from "@corvo/qa-engine/protocol";

runEventSchema.parse({
  seq: 42,
  t: 183402,
  actor: "alice",
  view: "alice.tg",
  step: "notified",
  by: "agent",
  kind: "action",
  tool: "telegram_press",
  args: { label: "查看調查" },
  ok: true,
  ms: 812,
  changed: true,
  shot: "shots/42.webp",
});
```

Browser action adapters attach `target`: `{ layer: "semantic", ref: "e12" }` or `{ layer: "pixel", x, y, viewport: { width, height }, image: { width, height }, path?: [{ x, y, t }] }`. Pixel coordinates use the observation image; both dimensions allow replay to map them back to CSS viewport coordinates. `path` records intermediate cursor positions in image coordinates with run-relative timestamps. Non-browser actions such as the Telegram example may omit `target`.

Semantic targets also accept optional `role`, `name`, `label`, `point: { x, y }` and `viewport: { width, height }`. The point is the visible target center in CSS viewport pixels. `ref` is optional for document-level navigation; older ref-only events remain valid. `action.step` correlates this per-action evidence and actual layer with the current step, without adding duplicate fields to step lifecycle events.

Recording uses rrweb only. `recordStart` and `recordStop` take `{ views: "all" | string[] }` and return `{ format: "rrweb", recordings: [{ view, index }] }`, where `index` is the relative rrweb event index path, e.g. `views/alice.web/index.json`. `ReplayEvent` retains the original browser `event.timestamp` separately from the stage receipt time `t` and view-local `seq`. `shot` references the after-action still screenshot; optional `beforeShot` on an action references the before-action still. Older action events without `beforeShot` remain valid. No trace or video field is part of the protocol. Console, network, page errors and crashes have separate run event kinds. Artifact schemas `ReplayIndex`, `ReplayManifest` and `ReplayAssets` are also exported from `./protocol`; they describe gzip blocks/checkpoint pointers, per-document clock calibrations, recording gaps and content-addressed resource maps. Control requests and the existing event envelope are unchanged. See [stage artifact details](../qa-stage/README.md#session-replay-artifacts).

`controlSchemas` pairs boundary validators with the corresponding `StageClient` methods:

| Method                       | HTTP endpoint                              |
| ---------------------------- | ------------------------------------------ |
| `openView` / `closeView`     | `POST /views` / `POST /views/close`        |
| `renderView`                 | `POST /views/render`                       |
| `setStep`                    | `POST /actor/step`                         |
| `fire`                       | `POST /fire`                               |
| `expect`                     | `POST /expect`                             |
| `recordStart` / `recordStop` | `POST /record/start` / `POST /record/stop` |
| `flushArtifacts`             | `POST /artifacts/flush`                    |
| `health`                     | `GET /health`                              |
| `events`                     | `GET /events?afterSeq=<afterSeq>` (SSE)    |

`closeView` takes the JSON body `{ view }`. `events.request` validates the decoded query object (HTTP adapters convert the query string to a number); `events.response` validates a collected batch. Each SSE payload uses `runEventSchema`. Expect conditions are JSON objects with a `type` discriminator so surface adapters can add checks; full flow validation belongs to the flow schema. `expect` may return an optional redacted `condition` beside its result. `StageRecorder` uses that condition in its reconstructed event and returns only the domain result, preserving response/event deduplication when credentials were masked. Both old/fake responses without it and responses with it are covered by the reusable contract. Strict HTTP clients must be upgraded with the stage to accept this response field. `openView.storageState` is an inline JSON object and is omitted from the response. Artifact flushing accepts a directory or per-path signed URLs.

`renderView` takes `{ view, content }` and returns `{ view, rendered: true }`. `RenderedContent` and `renderedContentSchema` describe the bounded chat/email payloads. The conductor-only request replaces the content of an open rendered view with the same template; it emits no content-bearing run event. `FakeStage.renderRequests` records detached requests for adapter tests and rejects closed, page or mismatched-template views. See the [rendered view payloads](../qa-stage/README.md#rendered-views).

`setStep` takes and returns `{ actor, step?, level, barrier? }`, using only the conductor token. The conductor calls it exactly once per step immediately after logging `step_started`, before tool discovery, the turn or expectation-only check; failure is a port error. The same call sets the actor's trusted gateway step and operation level and resets per-view console/network diagnostics, without emitting a duplicate lifecycle event. New views inherit the actor's current step; omitting `step` clears it and resets diagnostics. The existing pixel-layer endpoint also owns diagnostic boundaries, so stage and conductor must support these unified semantics together. Recording drivers may consume `StageDrivers.setStep`. See the [stage README](../qa-stage/README.md#step-boundaries-and-expectations) for the five bundled checks and diagnostic scope.

Model access defaults to `{ mode: "inherit-login" }` through `modelAccessSchema` and `DEFAULT_MODEL_ACCESS`. `{ mode: "env", env: Record<string, string> }` is explicit. Runtime and credential adapters must apply this default when access is omitted; the future CLI should use the same default. No CLI behavior changes in this package.

## Fakes and adapter contracts

```ts
import { it } from "vitest";
import {
  FakeExecutor,
  executorContract,
  MemoryRunStore,
  runStoreContract,
} from "@corvo/qa-engine/testing";

it("implements Executor", async () => {
  await executorContract(new FakeExecutor(), {
    runId: "r1",
    placement: "local-host",
    actors: ["alice"],
  });
});

it("implements RunStore", async () => {
  const store = new MemoryRunStore();
  await runStoreContract(store, async (id) => store.getRun(id)?.events ?? [], "r1");
});
```

Each port has a matching `<camelCasePortName>Contract` function. These functions throw on a violated contract, import no test framework and can be called from an adapter's Vitest tests. Give each invocation a fresh adapter/fixture. Contracts that need to observe external effects take an adapter-specific reader: `runStoreContract` reads events, `artifactStoreContract` reads a signed URL, and `notifierContract` reads delivered summaries. `LeaseSpec.requests` lists `{ actor, kind, count? }` selections and combines them atomically with legacy named `LeaseSpec.resources`. `Lease.allocations` returns the selected `{ actor, kind, resource, value }` identities and private values; `expiresAt` is an absolute clock timestamp. Typed acquires wait up to `timeoutMs` (default ten minutes), honor cancellation and reject with `lease-timeout`; `ttlMs` defaults to one hour. Adapters must never hold a partial set while waiting and must make expired resources available even after the holder dies. Release is idempotent and cannot release a reassigned resource. Callers stop work by `expiresAt`.

`leasePoolContract` checks exclusion and reacquisition for legacy names. `typedLeasePoolContract` checks typed selection, cancellation, expiry and stale release with an isolated fixture whose requests exhaust a pool. The caller supplies a test timeout for adapters that wait on I/O; adapter tests additionally exercise concurrent requests, all-or-nothing selection and cross-process recovery. Public `leaseVariables` exposes only account identity fields and `runMarker(runId)` derives a stable short marker without I/O.

`agentRuntimeContract`/`agentSessionContract` consume a normal turn, a turn aborted mid-flight and a pre-aborted turn, checking usage, one terminal event, close and rejection after close. The mid-flight abort fires on the turn's first event or after `abortAfterMs` (default 50), uses `cancelInstruction` when given so the agent is busy, and must end the turn with `error` or `budget` within `cancelWithinMs` (default 5000); the contract races the turn against that deadline, so an adapter that ignores abort fails instead of hanging, and the session is still closed. An optional `running(session)` probe must report false after close, so a process adapter can prove nothing it started is still alive. `ScriptedRuntime` accepts a list of turn scripts and an optional async tool handler; each new session starts its own script index. Scripts may emit only `text`, `tool_call`, `usage`, `turn_end`; omitted usage/termination is completed with zero usage/`done`. Tool exceptions and aborted/closed turns end with `error`. Handler cancellation receives an `AbortSignal`; the fake stops waiting even if the handler does not cooperate, preserving the invoked `tool_call` before terminating the turn. No real tools run unless the test supplies a handler.

`FakeExecutor` exposes provisioning and disposal records. `FakeStage` queues configured expect results, assigns events using its injected clock and throws when a result is missing. `stepRequests` records trusted step-start calls and `currentSteps` tracks the current step per actor. Closing a recording view emits `record_stopped` before `view_closed`. It returns recording index metadata without writing files; artifact flushing only records the request. `MemoryRunStore.getRun` returns a detached snapshot. `FakeClock.advance(ms)` never waits in real time.

Run `pnpm --filter @corvo/qa-engine test` for examples, all fake/contract tests, JIT export resolution and dependency-boundary tests.

## Run and step state machines

The domain entry exports `RunState`, `StepState`, `createRunState`, `createStepState`, `transitionRun`, `transitionStep`, `deriveVerdict` and `CLEANUP_ACTIONS`. These functions perform no I/O and never read a system clock. Pass `Clock.now()` as `now`; tests use the existing `FakeClock`. `RunState.phase` uses the protocol's `RunPhase` and results use its `Verdict`; protocol events and ports are unchanged. `RunEventInput` is a conductor command, distinct from the append-only protocol `RunEvent`.

The normal run commands are `start` → `stage_ready` → `lease_acquired` → `setup_done` → `steps_done` → `judged`, moving through queued, provisioning, leasing, setup, running, judging and cleanup. `judged` takes terminal step states and protocol `JudgeResult` values. Any active phase, including queued and judging, accepts `error`, `timeout`, `budget` or `cancel` and enters cleanup. Finished runs reject every command. Other commands in the wrong phase throw an English error.

```ts
import { createRunState, transitionRun } from "@corvo/qa-engine";
import { FakeClock } from "@corvo/qa-engine/testing";

const clock = new FakeClock();
let run = createRunState({ now: clock.now(), timeoutMs: 60_000 });
run = transitionRun(run, { type: "start" }, clock.now());
clock.advance(60_000);
run = transitionRun(run, { type: "tick" }, clock.now());
// run.phase === "cleanup", run.outcome === "error"
```

`timeoutMs` is optional and bounds each attempt from queuing through judging. The conductor must stop sending all events once the run is `finished`. The conductor sends `tick` while awaiting work; valid progress at or after `deadlineAt` also enters cleanup rather than accepting late success. The reducer does not schedule timers, abort tasks or perform cleanup. The conductor must stop active work before cleaning up, and must not pass its canceled run signal to cleanup operations. Cleanup is outside the attempt deadline so timeout/cancellation cannot skip resource release. A `tick` during cleanup returns the same state unchanged, including after the deadline.

In cleanup, `pendingCleanup` lists work the conductor must perform in order: `teardown`, `release_leases`, `flush_artifacts`, `dispose_stage`. Acknowledge each settled operation with `{ type: "cleanup_done", action, error?: string }`. An unavailable resource makes that operation a no-op, which still needs acknowledgement. An action cannot be skipped or acknowledged twice. Report an action failure through `error` on its acknowledgement so later cleanup still runs; failures are retained in `cleanupErrors` and make the verdict `error`. Cancellation takes precedence. Further interruption during cleanup preserves its progress. Completion is impossible until every action is acknowledged; actual resource cleanup belongs to the conductor.

After the final acknowledgement, a first-attempt `failed` outcome automatically returns to `queued` with `attempt: 2`, a fresh deadline and the failed result in `previousAttempts`. The conductor must provision fresh resources and recreate step states. The second attempt always finishes; `passed`, `error`, `inconclusive` and `canceled` never retry. A teardown failure makes the verdict `error` and prevents retry, so the run is not retried in an untrusted environment. Any other cleanup failure also prevents retry. This adds the cleanup → queued retry edge to the per-attempt diagram in [issue 999](../../ARCHITECTURE.md) to implement [P1's single automatic retry](../../ARCHITECTURE.md). No protocol change is needed. A successful retry finishes as passed while retaining the original failed attempt.

Steps begin waiting. `start` enters agent, `step_done` enters checking, and `expect` with a protocol `ExpectResult` enters passed or failed. `fail` terminates agent/checking with blocked, timeout, budget, error or canceled. Passed and failed reject every command. `replaying` and `healing` remain reserved types with no P1 transitions.

`deriveVerdict` uses this precedence: canceled step → canceled; incomplete/empty steps or execution failure → error; expect/judge failure → failed; uncertain judge → inconclusive; otherwise passed. A step failure caused by `blocked` or `timeout` makes the run verdict `error` and does not retry: a test that could not complete must remain distinguishable from a failed assertion. Execution failures remain distinguishable from failed assertions even though both produce a failed step. Run-level interruption and cleanup failure determine their own outcomes without requiring completed steps.

### Executor lifecycle checks

`ProvisionSpec.views` optionally carries the compiled views' `surface` fields, so an executor can reject unsupported requirements before starting a stage. Pass `Object.values(plan.views)` when provisioning a compiled plan; local-host rejects the `desktop` surface. Existing callers without view requirements remain compatible.

`executorContract(executor, spec, checks?)` can verify a real stage without introducing I/O into the engine. Inject `health(handle)`, `unauthorized(handle)` and `disposed(handle)` to check readiness, rejection of requests without a token, and removal of the process and temporary directory after idempotent disposal. `unsupportedSpec` checks explicit rejection and disposes an erroneously accepted stage before failing. The fake executor shares the local-host desktop restriction.

## Conductor

`runFlow(plan, deps, signal?)` runs a compiled plan's user lanes concurrently and returns `{ runId, verdict, runs }`. It uses no AI: given the same port behavior it takes the same path, and every test uses the fakes in `./testing`. `deps` supplies the ports (`Executor`, `connectStage(handle)`, `LeasePool`, `AgentRuntime`, `HookRunner`, `RunStore`, `Clock`, `IdGen`), the target base URL, `qa.md` and persona text, and the artifact destination for each run.

Each attempt follows the run state machine: create the run → provision one stage for every user actor → atomically acquire all actor and flow `lease` declarations (when present) → run setup hooks → open every actor's `web` views at `new URL(start, target.url)` with any returned storageState and start rrweb recording when `record` includes it → run the lanes (below): for each step, one turn with `buildStepInstruction(step)` when that step has `do`, in that actor's own agent session, then its expectations through `StageClient.expect`. The first step that does not pass, in any lane, ends every lane. Cleanup then acknowledges `teardown`, `release_leases`, `flush_artifacts` (stop recording, flush) and `dispose_stage` in order, never with the canceled signal; each action runs all of its operations and reports their failures together.

Interrupting an attempt stops waiting for the port call in progress, but the call keeps running. Before teardown hooks run, the conductor waits up to `stopTimeoutMs` (default 30000) for every interrupted call to settle; `HookRunner` and the other ports must settle soon after their signal aborts. A call that does not settle in time becomes a `teardown` failure, and teardown runs anyway. A stage, lease or agent session that an interrupted call yields late joins the attempt while its cleanup action (`dispose_stage` for stages and sessions, `release_leases` for leases) is still ahead, and that action releases it. Once that action has started, the resource is released at once, and the cleanup action in progress waits for that release before it is acknowledged; a failure is reported under that action as `late <action>: …`. Only a resource that arrives after cleanup has finished is released in the background, since the run already recorded that interrupted work did not stop in time.

Canceling during cleanup does not stop cleanup: every remaining action still runs, and the verdict becomes `canceled`.

`ConductorDeps.onCleanup(runId, confirmed)` optionally reports cleanup evidence
synchronously, once per attempt, after all cleanup actions and late releases settle
but before final cache handling, event flush and `finishRun`. `confirmed` is true only
when the attempt has no cleanup errors, including session closure and teardown. A
trusted observer records this without I/O; no callback means cleanup is unknown, not
successful. This acknowledgement is independent of final persistence: a later write
failure cannot turn failed cleanup into successful cleanup or discard successful
cleanup evidence. It does not assert that the run result was stored.

`buildAgentSystem` combines the QA role, `qa.md`, the flow's name and story, the actor and its persona; hooks and their results never enter it. Each turn carries only the current step. Hook params and step strings resolve `{{vars.*}}`, `{{run.marker}}` and public `{{lease.*}}` fields. The first `run_phase` records the marker; `lease_requested` records what the run waits for (actor, resource kind, count, a named resource's ID and the actor's first step) before the pool is asked, and the wait ends with `lease_acquired`, which records public resource identities without credential values, or `lease_failed` with `timeout`, `budget`, `canceled` or `error`. A fresh retry receives a fresh marker.

| Situation                                                                                         | Step                    | Verdict                 | Retry                       |
| ------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------- | --------------------------- |
| Expectation fails                                                                                 | failed (`expect`)       | failed                  | once, fresh stage and lease |
| Agent ends the turn `blocked`, `budget` or `error`                                                | failed with that reason | error                   | no                          |
| The turn's agent actions do not reach the log in time                                             | failed (`error`)        | error                   | no                          |
| Step exceeds `within` (default 5 minutes)                                                         | failed (`timeout`)      | error                   | no                          |
| Starting the step's session, or closing the previous one on a level change, outlasts `within`     | failed (`timeout`)      | error                   | no                          |
| Run exhausts `budget.minutes` / `budget.usd`, or exceeds `budget.actions`                         | —                       | error                   | no                          |
| Caller's signal aborts, including during cleanup                                                  | —                       | canceled                | no                          |
| Provisioning, lease or setup hook throws                                                          | —                       | error                   | no                          |
| Teardown or any other cleanup action throws                                                       | —                       | error                   | no                          |
| An agent session fails to close, or a close the step stopped waiting for outlasts `stopTimeoutMs` | —                       | error (`dispose_stage`) | no                          |
| A step has `judge`                                                                                | —                       | inconclusive at best    | no                          |
| A step's agent does not save every `save` name itself                                             | failed (`error`)        | error                   | no                          |
| A `wait_for` condition does not hold within the step                                              | failed (`timeout`)      | error                   | no                          |
| Every unfinished lane waits for another (deadlock)                                                | —                       | error                   | no                          |

Budget interruptions record `errorReason: "budget"`; exactly N actions are allowed by `actions: N`. A lease timeout remains an infrastructure error and never sets the budget reason. When actors have already failed and review exhausts the budget, keep `failed`, record an incomplete review and retain the normal retry. Classification uses both verdict and budget reason: only error/unresolved budget interruptions become env; failed attempts keep the normal classification rules and notification owner. A confirmed product-bug still goes to its area owner; incomplete review still follows the agent rule. Discord summaries retain the budget marker. Cleanup still runs.

Configuration accepts `budgets: { T1: { actions: 40, minutes: 6, usd: 1 } }` for per-tier defaults and `confirmAbove: { actions: 500, minutes: 30, usd: 5 }` for CLI estimate confirmation. Resolve the tier from defaults → suite → flow, then merge budget fields in order: tier budget → `defaults.budget` → suite budget → flow budget. Actions must be a positive integer; minutes and usd must be positive finite numbers. Omitted run limits are unrestricted; omitted confirmation thresholds use the values above. Subscription usage omits dollars. The default USD mode stops after reported spend reaches the limit. For a local API-key run, select [pre-call hard enforcement](../../apps/qa/docs/flow-schema.md#per-attempt-usd-hard-limit-local-api-keys) to reserve funds across all roles before each request. See the [configuration reference](../../apps/qa/docs/flow-schema.md#configuration-and-merge-order).

Only `failed` retries, as the state machine decides; P1 does not retry `error`. The retry is a new stored run whose metadata is `{ attempt: 2, retryOf }`; the first run keeps its `failed` result. If the retry fails too, the verdict stays `failed`. No judge is available yet, so a step's `judge` is logged as an inconclusive `judge_result` instead of being skipped.

The conductor is the run log's only writer, and the log follows cause and effect:

- Its own events: `run_phase`, `stage_clock`, `step_started`, `step_finished`, `agent_text`, `usage`, `judge_result`, `run_finished`.
- Control calls (`view_opened`, `view_closed`, `expect_result`, `record_started`, `record_stopped`) are logged when their response arrives: `by: "conductor"` for the conductor's calls, `by: "hook"` for calls a hook makes through `HookContext.stage`. Closing a view that is recording also logs its `record_stopped`. The stage reports the same results as `by: "conductor"` events; each result is kept once, from whichever copy arrives first. Copies match on their whole content except `seq`, `t` and `by`, so concurrent calls never pair with each other's results; a stage event nobody reconstructed is forwarded, and a copy whose content differs is kept twice rather than lost.
- Every other stage event (agent actions, console, network, page errors) is forwarded from a cursor with a new run sequence number. Each tool call must produce one agent `action` event. After a turn the conductor waits up to `actionEventsTimeoutMs` (default 10000) for them before checking expectations; if they do not arrive, the step fails with `error` rather than writing expectations ahead of the actions they depend on. A step that times out or is interrupted stops waiting at once.
- A streaming adapter keeps delivering for `eventGraceMs` (default 1000) after the last stage call before the stream closes.

Every `t` in the run log is milliseconds since the run started, on a clock that is never set back when the `Clock` has `monotonic`. The stage counts from its own start on its own clock, and recordings and the stage's own `events.ndjson` keep that stage time. A run that records measures the distance between the two over up to ten `health` round trips. Each trip leaves a range of possible offsets; the run uses the middle of the range common to all of them, and only if its worst error is 50 ms or less. The measurement runs beside the attempt, which never waits for it, and gives up after 5 seconds or when cleanup starts. Until the offset is known a stage event is logged at its arrival, afterwards at its stage time plus the offset.

A run that records logs `stage_clock` when it starts measuring and again as soon as it has a result, whatever phase it is in. The last one counts:

| `clock`                                       | Meaning                                                                                                                                                                       |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ offset, error }`                           | Run time is stage time plus `offset`, wrong by at most `error` ms                                                                                                             |
| `{ unavailable: "measuring" }`                | Not known yet. Treat a recording as if it could not be aligned until the result comes                                                                                         |
| `{ unavailable: "unanswered" / "imprecise" }` | The recording cannot be aligned. Play it in stage time and say so; do not infer an offset from events, or use run times to seek in it                                         |
| no `stage_clock`                              | The run recorded nothing, or the log is from before this event and mixes run time with stage time. Only then may a reader infer the offset from events that both logs contain |

`packages/qa-replay/src/alignment.ts` turns this into what a player counts, where it ends and where it goes when a live run's state changes. Read it there instead of from the event.

The current version reads older logs. Run events are strict and have no version of their own, so an older version rejects a log with a field or kind it does not know. The offset is measured once per attempt; a stage does not restart within one.

`seq` is the run's own and `t` never decreases. Before anything reaches the run store (events, reasons, cleanup errors, `finishRun`), the stage's conductor and actor tokens and any `deps.secrets` are replaced with `[redacted]`, in JSON keys as well as values; keys that redact to the same name are numbered (`[redacted]#2`). Adapters keep their own masking; this is the last boundary, not a substitute.

When masking a valid URL would make it invalid (for example, replacing its origin), JSON redaction uses `https://redacted.invalid/`. Invalid input URLs remain invalid. `RunLog` validates the redacted event before enqueuing a store write or allocating its sequence number. A validation failure names the component, known event kind and top-level schema field, without including payload values or arbitrary JSON keys. The conductor can then persist cleanup events and an `error` verdict; actual store I/O failures still stop the write queue. `parseRunEvent` exposes the same safe diagnostics to HTTP event consumers.

Plans the conductor cannot run are rejected before anything is provisioned: steps on system actors, declarative step `run`. `expect_always` runs after completed steps, including after a local expectation failure. Local expectations stop on the first failure; applicable invariants continue, and later exceptions preserve an earlier expectation failure. Unbound view invariants fan out to matching lane views and skip lanes with no matching surface; explicitly bound view invariants run only in lanes declaring that view. System invariants run even without views. Hooks run through the existing `HookRunner` port. Its `HookContext` carries the target, actors, view specs, leases and a snapshot of attempt-local vars. A hook may return `{ vars, storageStates }`: vars merge shallowly, and storageStates maps stage view IDs (`HookContext.stageViews`, per actor and view) to private control data. Setup runs before `openView(storageState)`, rrweb recording and the agent. Storage state never enters the brief, run metadata or event payloads; cookie and local-storage values are also registered with the run redactor. A teardown failure still makes the run `error` without retry.

Later hook params, step instructions and expectations resolve `{{vars.name}}` and nested paths against the merged vars, and `{{vars.<actor>.<name>}}` against that actor's blackboard vars (a hook var named like an actor that saved vars is an error); an unknown path fails explicitly. A retry starts with fresh vars. The host adapter in `apps/qa/src/hooks/` loads TypeScript hooks, handles `browser.signIn` and caches email OTP sessions outside the engine. `FakeHooks` records context snapshots and accepts a handler that can return a `HookResult`; `FakeStage.openRequests` retains private requests for assertions, while its views and events omit storageState.

### Reviewer evidence

Each step's evidence retains up to 256 events and 96,000 characters of event JSON.
Actions and assertion results have first priority. Page errors and crashes,
console errors, failed requests and requests using methods other than GET, HEAD
or OPTIONS have priority over background traffic. The bundle also carries
captured views and screenshots in their own fields. The full event log retains
the original events.

The evidence combines network requests within a step by view, method, URL and
outcome, including requests separated by actions or assertions. A repeated request
uses `seq` for its first sequence, `lastSeq` for its last sequence, `occurrences`
for the number of requests, and `maxMs` for the slowest duration.
Identical console messages within a view and level carry the same sequence and
occurrence fields.

If those summaries still exceed the event budget, the collector reserves space
for the first and last background request and console message where possible,
then fills the remaining space with background evidence that fits.
`omittedEvents` gives the number of omitted original
events by kind. Event overflow makes a bundle incomplete only if it drops
higher-priority evidence. The reviewer request still has a 256,000-character limit.

### Lanes, blackboard and deadlock

Every user actor's lane runs as its own task. Before each step the lane waits in `LaneScheduler` (`src/lane-scheduler.ts`) until the step's `after` steps have passed and its signal `wait_for` (`<actor>.<signal>`) has been sent; only then is `step_started` logged, so step times show which lanes really ran together. The conductor is the mediator: lanes never talk to each other, and every wait goes through its state. A step with a condition `wait_for` starts, then polls `StageClient.expect` every `waitForPollMs` (default 1000) until the condition holds, within the step's `within` deadline, before its turn.

The blackboard lives on the stage, which serves `vars_set`, `vars_get` and `signal_send` to agents (see the [stage README](../../ARCHITECTURE.md)). Each actor writes only its own vars; any actor reads them. The conductor follows the same writes through their successful agent and program `action` events, which carry the trusted actor: `vars_set` feeds `{{vars.<actor>.<name>}}`, and `signal_send` releases waits. A step with `save` asks its agent to call `vars_set` for each name; a name the agent did not write during this step fails it, even if an earlier step saved the same name. Agent action events must carry their `actor`: the conductor waits for each lane's own actions, so one lane's slow tool call never delays another lane's checks.

When every lane that has not finished is waiting on another lane's step or signal, no lane can continue: the run logs a `deadlock` event (`lanes: [{ actor, step?, waitsFor }]`, `step` omitted for a finished lane), ends as `error` without retry, and its reason lists the same graph, for example `Deadlock: alice at step ask waits for signal bob.ready; bob at step answer waits for signal alice.ready`. Detection happens as soon as the last lane starts to wait, with no timer. A lane polling a condition `wait_for` counts as active, since an outside system may still make it true; its step deadline bounds it.

A view several actors declare is opened once per actor with the stage view ID `<actor>.<view>` (`alice.web`); a view only one actor declares keeps its plain name, so single-lane runs are unchanged. Hook `storageStates` keys are these stage view IDs. Every lane's `lease` is acquired in the one atomic request, under the first lane's actor; a named resource reaches `HookContext.leases` and `{{lease.*}}` only for the actors that declared it, and the flow's own named resource belongs to the first lane's actor. When one lane's step fails, the conductor stops the other lanes' work: a step stopped midway logs no `step_finished` and does not count towards the verdict.

### Together release

`src/together.ts` coordinates each barrier. Each participant prepares its final
surface command with `arm({ tool, args })` and ends its turn; the conductor follows
trusted `armed` events and waits for every participant's turn before calling
`StageClient.fire({ barrier, actors }, signal)`. No partial group is fired. The
combined step deadlines cancel release. Before fire, timeout reasons name missing
actors; during fire, every waiter receives the originating participant's timeout,
with its step ID and a warning that actions may already have executed. The HTTP
client follows these deadlines rather than its ordinary 30-second request limit.
A failed action makes the step an error. Every participant then checks its own
expectations; only when all pass does the scheduler mark the barrier passed.
The brief tells together agents to arm exactly once and stop without executing
the final operation. Hook workers cannot call fire.

Deadlock diagnostics identify barrier dependencies by their participant names.
Waiting for arms or fire is not yet included in deadlock detection; participant
step deadlines bound those waits.

The response and `together_fired` event carry `actions: [{ actor, step, tool,
startedAt?, ok }]` and `maxSkewMs`. Timestamps are stage-clock milliseconds just
before calling each command's executor; failed preparation has no `startedAt`.
The stage emits `together_warning` when the skew exceeds 100ms; skew alone never
fails a run. `StageRecorder` reconstructs both events from the response and
matches stream echoes so each persists once even if SSE lags. Cached arms remain
P4 work. The stage's local two-browser test measures both this skew and DOM click
time skew; no external environment or model is required.

### Operation levels

`StageClient.setStep({ actor, step?, level, barrier? }, signal?)` uses the shared
`controlSchemas.setStep` request/response, served at `POST /actor/step`. It sets the
trusted active step, operation level and console/network diagnostic scope before agent tool discovery. Omit `step`
to clear it and reset diagnostics. The conductor calls it once for every step after `step_started`; `ConductorDeps.level` overrides
all compiled step levels for a run. On level changes the conductor closes the
previous agent session and creates a new one so clients rediscover the allowed
tools. Pixel step instructions require screenshot coordinates and `screen_*`.
The fake stage and reusable stage contract implement the same method. Hook worker
APIs intentionally exclude it; only the conductor owns execution levels.

Pixel `action.target` retains the existing image coordinates and viewport/image
sizes, with optional `scale`, CSS `point` and `crop` fields for replay and target
comparison. Existing targets remain valid. Pointer movement is recorded by the
page driver; no new event kind or step lifecycle schema is introduced.

### Program flows

An `ExecutionPlan.run` is an optional async function, mutually exclusive with
nonempty declarative steps. The app loads it; compilation never invokes it.
The conductor passes `ProgramContext` with actor `tool` / `do` proxies, typed
`expect` methods, `together` and a cooperative cancellation signal. Calls become
ordinary `step-N` entries; gateway tools also count as actions. Each actor queues
its own calls, while different actors run concurrently. `together` waits until
all distinct actors have entered their trusted step before sending one batch.
`actor.tool()` returns `ToolResult`, including `ok: false`, while keeping that
step/run failed. In a partially failed `together`, each actor keeps its own outcome;
the combined Promise rejects. Queued calls stop after a failure, while dispatched
calls can finish. Failures remain in the verdict even if caught. This batch API
has no declarative barrier `arm`/`fire` API or skew events. Declarative together is
already available via [PR 1223](../../ARCHITECTURE.md); only
declarative flows record `together_fired`, skew and `together_warning`.
`defineFlow` infers counted user actor instance names from literal counts: for
`visitor: { count: 2 }`, use `context["visitor-1"]` and `context["visitor-2"]`,
including together/expect actors and `{{vars.visitor-2.code}}`. The base name is
absent; omitted count or one keeps it. Equivalent actor/step templates compile
once per run, with fresh IDs and variable resolution per call. Tool args resolve
`{{vars.*}}`, `{{run.*}}` and `{{lease.*}}` like declarative steps, so unknown paths
in template-like literal data also fail.
The optional `StageClient.executeTools` port uses `controlSchemas.executeTools`;
results arrive through HTTP and matching actor action events through the event
pump. Program tool events use `by: "program"`; agent tools keep `by: "agent"`.
Reports retain these methods and rrweb uses the existing lifecycle.

The CLI app evaluates the checked source in a restricted Node child, forwarding
validated IPC to this existing parent context. The engine stays pure: direct
`ExecutionPlan.run` callbacks supplied by other consumers are trusted host functions;
only flows loaded through the CLI adapter receive subprocess restrictions. The child
inherits only fixed LANG/TZ and can read its worker entry/scratch and write scratch;
it cannot read the original flow directory or lease files. Node permission denies
spawn/workers/addons/inspector. Linux seccomp separately denies sockets/connect,
io_uring, links and process signals (Node 22 permissions do not cover networking).
This requires Linux x86_64/aarch64, `/usr/bin/python3` and seccomp, failing closed
elsewhere. Run cancellation/deadlines kill synchronous loops; kernel parent-death
SIGKILL terminates children after host death. Unexpected exits fail explicitly.
The CLI checks Node >=22.13, disables native SQLite I/O with
`--no-experimental-sqlite`, and uses plain stdin/fd-3 NDJSON pipes rather than Node
IPC. Limits: 1 MiB per child line, depth 32, strings 64 Ki UTF-16 code units,
names/keys 128 characters, errors 2,048 characters. Invalid messages kill the child.
At most 128 calls may be in flight; stdin pending writes including the next frame
are capped at 8 MiB. Exceeding either limit kills the child with an explicit error.
Startup errors include bounded stderr. Program budgets default to 15 minutes.
Scratch is ~/.cache/open-qa/program-<pid>-\*, avoiding /tmp tmpfs (a tmpfs home still
uses memory). NOFILE 128, FSIZE 64 MiB per file, AS 2 GiB and V8 old-space 256 MiB
bound worker resources; AS was tested on Node 22.23.4/24.21.0. Cleanup restores
modes, logs failures without masking results and sweeps abandoned scratch older
than 24h at startup, skipping live owners and never following links. Host SIGKILL
may leave scratch; the stage supervisor handles its groups independently, and local leases recover
after TTL expiry on the next acquire. Seccomp additionally denies process
inspection/memory/signals, setpriority, mount/umount2/unshare/setns/pivot_root/chroot
and high-risk kernel APIs. clone/clone3 namespace flags are not filtered.
Node upgrades must re-audit native builtin permission bypasses (SQLite, v8,
report, module cache, fs variants, inspector, bindings and execution APIs).

AST lint remains the first layer. These same-UID processes are not a hostile-code
sandbox: Node's [permission limitations](https://nodejs.org/download/release/v22.23.4/docs/api/permissions.html)
include inherited descriptors, symlinks and runtime escapes. V8 flag changes/native
syntax remain possible; clone/execve remain available for Node startup/threads.
There is no total disk quota, CPU cgroup or container isolation. No secret descriptors
or original flow directory grants are supplied; new links are denied. Continue to run only reviewed branches, and use an
external OS sandbox/container for untrusted code. `prod: safe` still rejects program
execution.
