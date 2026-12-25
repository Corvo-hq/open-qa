# Flow schema v2

> Framework reads neutral names only. Convert old consumer data before upgrading; see the [cutover contract](open-qa-compatibility.md).

`@corvo/qa-engine` exports `flowSchema`, `suiteSchema`, `qaConfigSchema`, `FlowSpec`,
`SuiteSpec`, `QaConfig`, `defineFlow` and `parseFlow`. The engine validates data without
file access or variable resolution. `apps/qa` owns file loading and source positions.

## Validate

Run from the repository root:

```bash
pnpm --silent qa validate apps/qa/fixtures/flows/changelog.flow.yaml --root apps/qa/fixtures/flows
```

It prints `validated 1 flows`. Directory input recursively discovers
`*.flow.yaml` and `*.flow.ts`, sorted by path. It validates every `_suite.yaml`
and checks duplicate flow keys across the entire root, even for a selected
subdirectory; only selected flows are returned. An empty selection fails.
The nearest `.qa` ancestor supplies the config root; `--root` overrides it.
Without a `.qa` ancestor, the error asks for `--root`. A missing input path
reports `not found: <path>` and exits with status 1.

To demonstrate a validation failure:

```bash
pnpm --silent qa validate apps/qa/fixtures/invalid/unknown-expect.flow.yaml --root apps/qa/fixtures/invalid
```

It exits with status 1 and reports a path ending in:

```text
unknown-expect.flow.yaml:11:9 schema steps[0].expect[0]: unknown expect type web.urll
```

Missing fields point to their nearest existing parent (the root for missing `story`).
Invalid inherited values point to the config or suite file that supplied them.
Directory checks collect independent schema, parsing and compilation errors across
files in one pass. Invalid shared configuration and duplicate flow keys may stop
the check early. Sources and their parents within the configured root cannot be
symlinks; they are rejected before source contents are read. Discovery skips linked
flow files and linked directories.

## Lint

```bash
pnpm qa lint                          # defaults to .qa
pnpm qa lint .qa/suites/smoke
pnpm qa lint .qa --strict
```

Both commands accept `--root`. Diagnostics on stderr use `file:line:column rule message`;
the summary goes to stdout. Schema and compilation errors exit 1. Lint warnings
exit 0 by default and 1 with `--strict`; no warnings exits 0 in either mode.

| Rule             | Warning                                                        |
| ---------------- | -------------------------------------------------------------- |
| `story-length`   | Story has fewer than 20 Unicode characters after trimming      |
| `step-intent`    | `do` names a CSS selector, element id or numbered button       |
| `prefer-expect`  | `judge` is a fixed URL comparison or quoted literal text check |
| `require-expect` | No step `expect` or `expect_always` condition exists           |
| `smoke-budget`   | A T1 flow has neither an actions nor minutes budget            |

Lint uses conservative text heuristics, including English and Chinese phrasing;
it cannot determine whether a story describes a complete journey. Values inherited
from config or suite files count toward budgets and expectations, and diagnostics
retain their source file. Issue numbers such as `#123`, menu paths such as
`Settings > Billing`, and array indices such as `items[0]` are accepted. Class
selectors are flagged when backtick-quoted or introduced with `class` or `selector`.

CI checks `.qa` changes when at least one regular `*.flow.yaml` or `*.flow.ts` file
remains. CLI commands still reject empty selections. CI runs validate first, then
non-strict lint only if validation passes, avoiding duplicate error annotations.
Problem matchers annotate schema/compile errors as errors and lint findings as
warnings, and are removed even if a QA step fails.

## Configuration and merge order

`projectId` is a persistent opaque project ID, required by `run` and never generated
implicitly. `timeZone` optionally selects an IANA time zone; otherwise runs record
the CLI machine zone. Both belong at config top level, outside defaults. See
[execution snapshots](execution-snapshots.md) for the safe historical DTO and reader.

```yaml
# .qa/config.yaml
projectId: c7fced1c-f663-44d8-bd67-06a2ebbb4835
timeZone: Asia/Taipei
budgets:
  T1: { actions: 40, minutes: 6, usd: 1 }
  T2: { actions: 80, minutes: 12, usd: 3 }
confirmAbove: { actions: 500, minutes: 30, usd: 5 }
defaults:
  tier: T2
  budget: { actions: 80, minutes: 12 }
  record: [rrweb]
```

```yaml
# .qa/suites/smoke/_suite.yaml
tier: T1
budget: { actions: 40 }
tags: [smoke]
```

The loader uses optional `config.yaml`, the nearest optional `_suite.yaml` between
the flow directory and config root, and the flow itself. Directory validation checks all suite files, including empty and shadowed suites,
before loading flows. Each configuration layer is validated before merging. Later values override earlier ones; objects merge
recursively and arrays replace completely (including `[]`). A flow with
`budget: { minutes: 6 }` gets `{ actions: 40, minutes: 6, usd: 1 }` in this example.

`config.yaml` also accepts top-level `judge: { confidenceThreshold, timeoutMs, model }`: threshold 0–1 (default 0.7), timeout 1–300000 ms (default 60000), and an optional team LiteLLM deployment alias (required for team calls). Local tool-free sessions use the role’s optional provider-specific override (for example, `localModel: { anthropic: opus, openai: gpt-5.6-sol }`) or the effective flow model. See [independent judge](manual.md#獨立-judge).

`config.yaml` also accepts top-level `budgets` keyed by `T1`–`T4`, and `confirmAbove`. Resolve the effective tier from defaults → suite → flow first, then merge each budget field in ascending precedence: `budgets[resolvedTier]` → `defaults.budget` → suite `budget` → flow `budget`. An omitted limit is unrestricted. Every actions limit is a positive integer; minutes and usd are positive finite numbers. Subscription runs have no dollar amount and do not apply usd limits. By default, USD limits stop work once reported spend reaches the limit. Overshoot depends on runtime reporting frequency. For local API keys, see [per-attempt pre-call enforcement](#per-attempt-usd-hard-limit-local-api-keys).

`confirmAbove` uses the same positive field constraints, with omitted fields defaulting to 500 actions, 30 minutes and USD 5. It controls CLI estimate confirmation, separately from run limits. Both local and remote CLI read it from `--root` (default `.qa`); remote still executes published flows. Estimates exclude budget-interrupted attempts.

`config.yaml` accepts `defaults` and `targets`. Suite fields are written directly
at the root. Both support `tier`, `tags`, `prod`, `budget`, `record`, `actors`,
`views`, `setup`, `teardown` and `expect_always`.

## Named targets

Optional `systems` selects `db`, `logs` and `github` by key from private `QA_RESOURCES`;
`systems.secrets` maps a tool secret name to a private env key. No credentials go in
`config.yaml`. See the [system surface guide](manual.md#系統-surface唯讀查詢) and
[resource inventory](accounts.md#系統-surface使用者要建立的資源).

Both `validate` and `lint` validate these fields, including unknown-field rejection:

```yaml
targets:
  local:
    url: http://localhost:3000
    allow: [localhost]
  staging:
    url: https://staging.example.test
    allow: [staging.example.test, "*.example.test"]
    access: cloudflare
  pre-deploy:
    url: https://staging.example.test
    allow: [staging.example.test]
    access: cloudflare
  prod:
    url: https://staging.example.test
    allow: [example.test]
    prodSafeOnly: true
```

Each target requires an HTTP(S) `url` without credentials, query or fragment and
at least one `allow` hostname. Exact names match that host; `*.example.com` matches
subdomains, not the apex or `example.com.evil.test`. Hostname rules contain no port
or scheme; every matched host inherits the target URL's protocol and effective port.
Thus an HTTPS target cannot downgrade to HTTP, and `localhost:3000` does not allow
other localhost ports. Include required asset/CDN domains explicitly; the same
protocol and port restriction applies to them. The target URL
must also match its allow list. Relative view `start` URLs resolve against `url`.
`--target` defaults to `local`; an unknown name lists available names.

`access: cloudflare` loads `QA_CF_ACCESS_CLIENT_ID` and `QA_CF_ACCESS_CLIENT_SECRET`
from the private `.qa/.env.local`. The stage attaches them only to the target's
exact HTTPS origin and blocks cross-origin redirects from that origin so tokens
cannot follow redirects. They cannot be resolved through agent secret references.
`prodSafeOnly: true` (and the name `prod`) rejects flows without `prod: safe` before
provisioning and enables the stage's production read-only network policy.

## Declarative fields

| Field                  | Shape                                                                                                                                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`, `name`, `story` | Required nonempty text; keys must be unique across the config root                                                                                                                                  |
| `version`              | Positive integer, default `1`; manually increment to invalidate caches                                                                                                                              |
| `tier`                 | `T1`, `T2`, `T3`, `T4`                                                                                                                                                                              |
| `heal`                 | Optional `auto`, `review`, `off`; defaults to review for T1, auto otherwise. T1 rejects explicit or inherited auto during validation. Inherits through defaults/suite.                              |
| `prod`                 | `never` (default) or `safe`                                                                                                                                                                         |
| `tags`                 | Text array                                                                                                                                                                                          |
| `budget`               | Optional positive integer `actions`, positive finite numbers `minutes` and `usd`                                                                                                                    |
| `record`               | Array containing only `rrweb`, per ADR 0008                                                                                                                                                         |
| `actors`               | Required nonempty name map: `role`, `kind` (`user`/`system`), `lease`, `views` (name array), `persona`, `count` (integer 1–20), `tools` (array of `db`, `logs`, `github`, `http`; defaults to none) |
| `views`                | Required name map: required `surface`, optional `start`, `chat`, `owner` (actor name)                                                                                                               |
| `lease`                | Optional flow-owned resource kind, or kinds joined with `+`, e.g. `telegram-group`                                                                                                                  |
| `setup`, `teardown`    | Array of `{ hook, params? }`; params contain JSON values                                                                                                                                            |
| `steps`                | Nonempty array when `run` is absent; each step needs `do`, `expect` or `wait_for` (or `run`, see below)                                                                                             |
| `expect_always`        | Expect array applied throughout the run                                                                                                                                                             |

Actor `lease: app-user+telegram-user` requests one resource of each kind; root
`lease: telegram-group` adds a shared flow resource. The conductor submits all
declarations in one atomic acquisition. Other single names retain legacy
`QA_RESOURCES` behavior. See the [manual](manual.md#lease-與-pool借用與帳號池)
for `QA_RESOURCE_POOLS`, migration, deadlines and public `{{lease.*}}` aliases.
In a view or step, `{{lease.self.*}}` reads the acting actor's own named
`QA_RESOURCES` lease, so one shared view can open each actor's workspace.
Hook params and step strings also accept `{{run.marker}}`; credentials are never
exposed by lease interpolation. These fields preserve actor ownership across user lanes.

Supported surfaces: `web`, `telegram`, `discord`, `email`, `testapp`, `desktop`.
Desktop is reserved for browser-external dialogs per ADR 0007. Schema validation
checks named actor/view references, unique step IDs, `after` references to existing
step IDs, and actor names in `do` maps. The engine's `compile` function adds
execution restrictions, cycle and prod safety checks; see its
[compilation guide](../../../packages/qa-engine/README.md#flow-compilation).
Both `validate` and `lint` perform schema validation and compilation, without starting a browser, running hooks, resolving secrets or calling a model. The group-binding and single-alert reference fixtures still fail compilation: group-binding because its plain multi-actor `answers` step is unsupported, single-alert because its `fire` step uses `run` on the system actor `ops`. The conductor does not run step `run` or steps on `kind: system` actors yet, so compilation rejects them with `step <id> uses run; the conductor does not support run yet` and `step <id> runs on system actor <name>; the conductor does not support steps on system actors yet`. System actors may still own views. `together` steps compile into per-actor arm steps and a barrier. They require user actors with `count: 1` (or omitted `count`) and either a shared `do` string or a `do` map naming exactly those actors; `actor` and `run` cannot be combined with `together`. A participant naming a `count > 1` group or one of its generated instances (for example, `member` or `member-1`) fails compilation with `together does not support counted actors yet: <name>`; define individually named user actors for the participants. Counted actors that do not participate in the `together` remain supported. The next step in each participating lane and explicit `after: <together-id>` wait for every participant to finish its fired action and checks. See the [manual](manual.md#together-怎麼做到真的同時) for arm/fire, deadlines and skew events.

Steps accept optional `id`, `actor` (name or name array), `do` (text or actor-to-text
map), `run` (text; rejected by compilation for now), `expect`, `judge` (text), `save` (name-to-text map), `level`
(`semantic`, `pixel`, `hybrid`), `after` (step ID or step ID array, any actor's), `wait_for` (a
signal as `<actor>.<signal>` or one expect), `together` (actor name array), and `within`. Durations use a positive
number followed by `ms`, `s`, `m` or `h`.

Every expect is a single-key object. Parameters accept optional `view`. Timed
checks also accept `within`.

| Kind                    | Other parameters                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `web.url`               | Required `matches`                                                                                                                      |
| `web.visible`           | `text`, or both `role` and `name`                                                                                                       |
| `web.images_loaded`     | None                                                                                                                                    |
| `web.no_console_errors` | Optional `ignore` text array                                                                                                            |
| `web.trace`             | Required `operation`, optional `outcome` (`passed` or `failed`), `scope` (`step` or `view`), and `within`                               |
| `web.network`           | Required uppercase `method`, exact `path` without query or fragment and integer `status` from 100 to 599, optional `scope` and `within` |
| `web.visual`            | Required `baseline` ID, optional `maxDiffRatio` (0–1, default 0) and `mask` CSS selector array                                          |
| `web.a11y`              | Optional axe `tags` and `exemptions` of `{rule, target, reason}`                                                                        |
| `telegram.message`      | Optional `from`, `contains`, `reply_to`, positive integer `count`                                                                       |
| `telegram.no_message`   | Same as message, plus required duration `for`                                                                                           |
| `discord.message`       | Same as message, plus optional `channel`, `embed_title`, `has_button`                                                                   |
| `email.received`        | Required `to`, optional `subject`                                                                                                       |
| `http.status`           | Required `url`, integer `equals` from 100 to 599                                                                                        |
| `db.count`              | Required `sql`, nonnegative integer `equals`                                                                                            |
| `db.row`                | Required `sql`, nonnegative row count or object `equals` with JSON values                                                               |
| `logs.contains`         | Required `filter`                                                                                                                       |
| `logs.entry`            | Required `filter`, optional `contains`                                                                                                  |
| `http.json`             | Required `url`, JSON `equals`                                                                                                           |
| `github.pr`             | Required `repo`, optional `title_contains`, `state` (`open`, `closed`, `merged`)                                                        |

Unknown fields and expect kinds are rejected. Strings allow `{{run.marker}}`,
`{{lease.some.path}}`, `{{vars.name}}` and `{{secrets.name}}`. Validation checks
only syntax; it never reads secrets or substitutes values. Only `{{` followed
by an identifier (allowing whitespace) starts a variable. Other braces, including
JSON closings `}}`, remain literal text. Missing closings after an identifier,
unknown variable paths, and extra braces such as `{{{run.marker}}}` are errors.

## Typed Web checks and device settings

```yaml
views:
  web:
    surface: web
    start: /sign-in
    isolation: context
    device:
      browser: chromium
      preset: mobile
      locale: zh-TW
      colorScheme: dark
steps:
  - do: "Open the sign-in form and submit the synthetic account."
    expect:
      - web.trace: { operation: web_click }
      - web.network: { method: POST, path: /sign-in, status: 200, within: 2s }
      - web.visual: { baseline: sign-in, maxDiffRatio: 0.001, mask: ["#clock"] }
      - web.a11y: {}
```

`isolation` selects a separate Chromium process (`process`) or a private BrowserContext in a browser shared by the same actor’s views (`context`) for a stage-managed page or rendered view. Omitting it inherits the stage's `page.isolation`, which defaults to `context` for headless runs and `process` for headed runs. A managed child window inherits the owner’s selection. Headless actors use separate browsers and clipboards; the views sharing a browser also share its clipboard. Headed browsers on the same desktop may share the system clipboard in either mode. The effective mode appears in the `view_opened` event and rrweb manifest. With two actors and six views on 2 vCPU / 4 GiB, cgroup peak memory fell by 27% and median view-open time by 45%. On 8 vCPU the screenshot medians were within 0.1 ms. Select `process` for the strongest isolation. A browser crash affects every view hosted by that process. See the [stage measurements and resource limits](../../../packages/qa-stage/README.md#isolation-measurements).

`device` is optional and applies to Web views. Chromium is the supported browser.
Firefox and WebKit declarations fail validation. The standard desktop viewport is
1568×980. The mobile preset uses Chromium's Playwright Pixel 7 emulation. Overrides
are `viewport: {width, height}`, `userAgent`, `hasTouch`, `isMobile`, BCP 47
`locale`, `colorScheme` (`light` or `dark`) and `deviceScaleFactor` (1–3).
Execution snapshots and rrweb manifests include the observed Chromium version
and effective browser settings when available.

Trace matches a Web tool operation such as `web_wait_for` or `web_click`, or
`web_callback` for a managed window. The default outcome is `passed`. Network
matches the request method, path and observed response status on the selected
view. In YAML, both searches start with the current step and also support
`scope: view` for retained observations in earlier steps. TypeScript
`ctx.expect.web.trace` and `ctx.expect.web.network` default to `scope: view`
because program tool calls and expectations run in separate steps. Visual and
accessibility are one-shot checks under an explicit step. Use the step's `within`
to bound the whole step.

A view may declare `popup: { allowedOrigins: [https://login.example.test,
https://app.example.test], callbackOrigin: https://app.example.test }`. Origins
must match exactly and must also pass the stage allowlist. Use
`web_open_window` with an existing view and a new view ID. The child inherits
the actor and emulation, copies supported cookies and localStorage, and closes
when the owning view closes or disconnects. By default, child navigations and
redirects are restricted to the owner's current page origin when the tool runs.
Existing cross-origin flows must list every permitted child navigation and
redirect origin in the owner view's `popup.allowedOrigins`. Complete child
actions before closing the owner. Declare a separate top-level view if it must
outlive the owner. Visiting the declared callback origin records an observation
on the owner. Check the application outcome separately. Unmanaged popups and
imports of IndexedDB or sessionStorage are blocked.

### Visual baseline workflow

1. Run the check in the intended environment and Chromium/device configuration.
   A missing baseline fails the check and publishes an actual PNG and JSON
   candidate. The JSON records the exact `repositoryPath`, `key`, `actualSha256`,
   `attemptId`, masks and threshold.
2. Check the candidate JSON’s `shotMasked` before approval. If false or missing, inspect the image locally for visible secrets before committing it. In the consumer repository's QA
   directory (typically `.qa`), copy the actual PNG to
   `<repositoryPath>.png`. Add a sibling `<repositoryPath>.json` with
   `schemaVersion: 1`, the candidate's `key`, a positive integer `version`,
   `sha256` of the approved PNG, `updatedBy`, `reason`, and `sourceAttempt`
   from the candidate's attempt. Commit both in a consumer PR. Increase
   `version` when replacing a baseline for the same key.
3. Rerun after review. Each execution reads the baseline from its checkout.
   The key includes case ID, flow revision, check ID, environment and the
   observed device settings. Any edit to the flow file changes its revision
   and requires renewed approval of every visual baseline in that flow. Remove
   superseded PNG and manifest pairs in the consumer PR once no maintained flow
   revision needs them. Browser changes can also yield a new key.
   Each check ID is unique per attempt (up to 12 captures per stage attempt).
   Steps with a visual expectation run directly to capture the current page.
   A comparison publishes expected, actual and diff PNGs plus JSON with the
   baseline audit and threshold. Different dimensions fail. Otherwise the
   ratio is changed RGBA pixels divided by total pixels. The runner never
   promotes captures to baselines.

Capture waits for fonts, disables animations, hides the caret and masks form
controls, iframes and `[data-open-qa-redact]` by default. Add CSS masks for
other sensitive or dynamic content before capture. Review rendered pixels
before sharing a candidate.

### Accessibility scope and diagnostic downloads

The scan runs axe against the view and its same-origin frames. Default tags are
`wcag2a`, `wcag2aa`, `wcag21a` and `wcag21aa`. The check also accepts
`wcag22aa` and `best-practice`. The evidence includes the engine version,
executed rules, violation impacts and node selectors, and rule IDs requiring
manual review. Exemptions apply to an exact rule and single node selector and
require a reason. Test keyboard order, visible focus, dialog focus return,
screen reader announcements, zoom and cross-origin frames manually.

Lightweight diagnostics capture selector or wait information, last browser
state, request IDs and redirect relationships, response status and timing,
console errors and page errors. Native Playwright trace is disabled. Request
and response headers and bodies are excluded, and URL credentials and query
parameters are removed. Console and page error text masks known secrets,
credential labels, bearer values, and compact JWT-shaped strings with an `eyJ`
header prefix. Unlabeled opaque tokens and JWTs logged in encoded or split form
can still appear. Keep credentials out of application logs.

Evidence is bounded to 150 rows per category, 64 retained step groups per view,
and the first 16 page view openings per attempt. Reopened views count toward
this limit. Diagnostic JSON records dropped rows and groups and the total
number of omitted view openings in `retention.droppedViews`.

Files follow the run's artifact retention and authorization rules. The local
run directory contains `stage/evidence/` when retained. The authenticated
project run artifact endpoint serves the same paths when indexed. Verified
CTRF attachments carry SHA-256 and their result trace context, including the
attempt, actor, view, step and event sequence. See [server downloads](server-api.md)
and [cloud retention](gcs-artifacts.md).

## TypeScript flows

```typescript
import { defineFlow } from "@corvo/qa-engine";

export default defineFlow({
  key: "public-site.changelog",
  name: "訪客看 changelog",
  story: "訪客想知道最近改了什麼",
  actors: { visitor: { views: ["web"] } },
  views: { web: { surface: "web", start: "/" } },
  steps: [{ do: "找到 changelog", expect: [{ "web.url": { matches: "/changelog" } }] }],
});
```

The `defineFlow` value import shown above is required. The loader statically reads
the AST and preserves field locations. Metadata accepts literal objects, arrays,
strings, numbers, booleans and null; parentheses, `as` and `satisfies` wrappers are
allowed. Variables, spreads, computed metadata and other top-level statements are
rejected.

A flow may provide an async `run(context)` instead of `steps`. `defineFlow` types
actor names and `context.expect` parameters. `context.<actor>.tool(name, args)`
dispatches through the stage gateway and returns `ToolResult`, including `ok: false`;
a negative result still fails that step and the run. Expected-denial checks cannot
pass, even when the flow inspects the negative result or catches the error. `.do(instruction)` uses an agent
turn. Program tools emit `by: "program"`; agent tools keep `by: "agent"`. Both are
counted by the event pump and terminal reporter and displayed by reports/event
projections. Successful program `vars_set` writes are available to later
`{{vars.<actor>.<name>}}` resolution; program `signal_send` releases the same
`wait_for` signals as agent calls.

For `actors: { visitor: { count: 2 } }`, `run(ctx)` exposes only
`ctx["visitor-1"]` and `ctx["visitor-2"]`, never `ctx.visitor`. `defineFlow` infers
these exact instance names from literal counts for proxies, together calls and
expectation actor parameters; the base name and out-of-range instances are type
errors. Omitted count or `count: 1` preserves the base name. Use instance names in
blackboard references too, such as `{{vars.visitor-2.code}}`; program flows do not
rebind base-name references to instances.

`context.together([{ actor, tool, args }, ...])` arms distinct actors' steps before
one batch dispatch. Each actor checks its own result; only failed results fail their
steps, while the combined Promise rejects on any failure. This API has no declarative
barrier `arm`/`fire` API. Declarative together is already provided by
[PR 1223](../../../ARCHITECTURE.md); only declarative flows record
`together_fired`, skew and the over-100ms `together_warning`. Program together does
not record these events or skew. Every call creates a dynamic step; a tool consumes one action.
Equivalent actor/step specifications reuse compiled templates within the run, with
fresh IDs and variable resolution per call. Tool args resolve `{{vars.*}}`, `{{run.*}}`
and `{{lease.*}}` like declarative steps; unknown paths fail, including template-like
literal test data. Failed operations stop queued calls and remain in the verdict even
when caught. Actors named `expect`, `together`, `signal` or `then` are reserved.

Validation and lint inspect the AST without evaluating code. A program without
`expect.*` or `actor.do()` calls receives `require-expect` (unless `expect_always`
exists). This syntactic check does not prove that a check executes. Only the
`defineFlow` import is allowed; embed data in the file instead of importing helpers.
Product imports, dynamic imports, import types, `require` (also parenthesized or used
as a value), `getBuiltinModule`, `eval` and `Function` (including `new Function`)
violate a **lint rule, not isolation**.

At execution, the app transpiles the exact checked snapshot without executing it
in the host, then sends it over IPC to a Node `--permission` child. The child gets
only fixed `LANG`/`TZ`, read access to its worker entry and a fresh scratch directory,
and write access only to scratch. The original flow directory is never granted,
even when the flow sits next to `.qa/.env.local`. Child processes, workers, native
addons and inspector are denied. Node 22 does not restrict networking: a Python 3
launcher installs Linux seccomp rules denying socket creation/connect, io_uring,
links and process signals before execing Node. Program flows require Linux
x86_64/aarch64, `/usr/bin/python3` and seccomp; unsupported hosts fail closed.

Plain stdin/fd-3 pipes carry NDJSON, never Node's reserved IPC protocol. Child frames
are bounded to 1 MiB, depth 32, strings 64 Ki UTF-16 code units, names/keys 128
characters and errors 2,048 characters. Parsing/schema exceptions and invalid
frames kill the child with `Invalid program worker IPC message`. Valid calls reuse
the parent context, preserving queues, vars/signals, failed-run tracking and events.
At most 128 calls may be in flight, and stdin pending writes including the next
frame are capped at 8 MiB. Either limit stops the worker with an explicit error.

The CLI defaults program `budget.minutes` to 15; explicit values override it.
Cancellation/deadlines and kernel parent-death SIGKILL stop synchronous loops.
Startup checks Node >=22.13 and includes at most 2,048 characters of startup stderr.
Limits: V8 old-space 256 MiB, NOFILE 128, FSIZE 64 MiB per file, AS 2 GiB (tested
with Node 22.23.4/24.21.0). Scratch uses `~/.cache/open-qa/program-<pid>-*`, avoiding
`/tmp` tmpfs; a tmpfs home still consumes memory. Cleanup restores directory modes,
logs errors without changing results and sweeps abandoned scratch older than 24h
on startup, skipping live owners and never following links. Host SIGKILL can leave
scratch. The stage supervisor cleans stage/browser groups independently; local
leases remain held until TTL expiry and recovery on the next acquire.

Known permission bypasses: native SQLite file I/O is disabled with
`--no-experimental-sqlite`; no secret descriptors are inherited; seccomp denies new
links. The deny list also covers ptrace/process_vm/pidfd, signal queues,
setpriority, mount/umount2/unshare/setns/pivot_root/chroot, bpf/perf, keyrings,
userfaultfd, kexec and kernel modules. clone/clone3 namespace flags are not filtered.
Node upgrades must re-audit builtins that perform native file/network/process/V8
operations without permission checks, including SQLite, v8, report, module cache,
fs variants, inspector, process bindings and execution APIs.

These restrictions are defense in depth, not a hostile-code sandbox. Node's
[permission limitations](https://nodejs.org/download/release/v22.23.4/docs/api/permissions.html)
include descriptors, symlinks and runtime escapes. V8 flags/native syntax remain
available; processes share a UID, execve/clone remain available for startup/threads,
and there is no total disk quota, CPU cgroup or container isolation. Only run
reviewed flows; unreviewed branches require an external OS sandbox. See the
[manual](manual.md#用程式寫的-flow) for the exact boundary.

`prod: safe` rejects program execution at compile time. Targets named `prod` or
configured with `prodSafeOnly: true` accept only safe flows, before provisioning.
Production aliases must set that flag; URL detection is not automatic. See the
[program flow manual](manual.md#用程式寫的-flow) for examples and failure behavior.

### Discord observer validation

The local runner supports `discord` alongside `web`. A Discord view requires
`chat`, a numeric channel ID or a variable such as `"{{lease.discord.channel}}"`.
The stage opens it as a rendered chat source and records it through rrweb. The bot
credential is the private inventory key `QA_DISCORD_BOT_TOKEN`.

`discord_read`, `discord_wait_for` and `discord_open_button` are the only Discord
tools. Compilation rejects unknown `discord_*` operations and explicit slash or
interaction instructions. Reply/post detection targets agent imperatives; waiting
for the product bot to reply and using URL paths such as `/report` are allowed.
Generic slash paths are not treated as commands; known `/stop` and `/steer` commands
remain rejected. Natural-language validation is conservative; runtime
permissions enforce the observer boundary. URL buttons open into an owned page
view under the existing target domain policy. See the [manual](manual.md#discord觀察卡片與開啟網址按鈕)
for the flow, tool arguments, filtering rules and limits.

System expectations (`db.row`, `logs.entry`, `github.pr`, `http.status`, `http.json`)
need no view and do not require actor `tools`. `db.row.equals` accepts a nonnegative
result row count or a field/value object matched within one row; `http.json.equals`
accepts any JSON value. Safe DB integers are numbers; integers outside the JS safe
range are exact strings, TEXT stays text, and blobs are base64. `logs.entry` accepts `filter`, optional `contains` and
`within`; `github.pr` accepts `repo`, optional `title_contains`, `state`
(`open`, `closed`, `merged`) and `within`. Existing `db.count` and `logs.contains`
remain supported. See [manual](manual.md#系統-surface唯讀查詢) for the read-only policy
and bounded result/pagination behavior.

DB CTE bodies cannot reference their own table name, even without `RECURSIVE`;
matching is case-insensitive and includes subqueries. Use distinct nested CTE names
because the check conservatively rejects shadowing. Logs, GitHub and HTTP expectations
(including `http.status`) retry every 5 seconds; `within` shorter than 5 seconds may
only check once. Allow at least one full interval when retries are needed.

## Count and personas

User actor `count: N` (integer 1–20) expands the actor and its steps into independent lanes; see the [manual](manual.md#6-多個使用者與同時操作) for generated IDs, dependency fan-out and typed-lease requirements. Same-group `{{vars.<actor>.name}}` references throughout cloned steps are rebound to each instance; cross-group references to the unexpanded group are rejected as ambiguous. Explicit instance references remain valid. System counts greater than one are rejected. `expect_always` is checked after every completed step, using that lane's matching views when no view is explicit; view conditions with no matching surface are skipped, while system conditions still run. Explicitly bound view invariants run only in lanes that declare that view. Invariant variables are rebound per applicable lane using the same counted-actor rules as steps, including nested values and whitespace variants. If an applicable lane belongs to another actor, or no applicable lane can determine ownership, an unexpanded counted-actor reference fails compilation with `variable from counted actor member is ambiguous; use an explicit instance name` (for actor `member`). Use an explicit instance name or scope the invariant to a view held only by that counted group. Local expectations stop on the first failure, then all applicable invariants are checked without replacing an earlier failure with a later exception. Only `run` loads and validates persona files (regular files, no symlinks, at most 16 KiB); `validate` and `lint` do not read them. The CLI resolves `.qa/personas/<name>.md` or a builtin before provisioning; `run --persona <name>` overrides all user actors and changes their step hashes. Omitted user personas are filled with `default` before run compilation, so hashes differ from validation-only compilation of that same omitted value. Step hashes include the persona name, not its text: when you edit the text under an existing name, bump the flow `version` so replay caches recorded with the old text are not reused.

`config.yaml` may also set top-level `heal.runtime` (`claude-code`, `codex` or `pi`),
`heal.model` to choose self-heal sessions. Pi requires an explicit model and
API/team credentials; subscription login is rejected. Its MCP image blocks are
forwarded to vision-capable models. Only observed gateway costs are recorded. Scan-gated Discord
notifications use the operator-controlled process environment
`QA_HEAL_DISCORD_CHANNEL_ID`, never config.yaml or the QA inventory;
`heal.discordChannelId` is rejected. See the
[self-heal manual](manual.md#自我修正與-t1-審核). They are distinct from the
flow's `heal` policy and cannot be placed under `defaults`.

## Local model and authentication settings

With no model settings, a local run uses Claude Code with subscription login. Open **Settings → Configuration → Local model defaults** in `open-qa studio --allow-run --root .qa` to select Anthropic (Claude Code) or OpenAI (Codex), choose subscription or API key, and pick a suggested model or enter a model ID. Leave the password field blank to keep the saved key. Studio stores its selections and keys in `.qa/.env` with mode 0600. The settings page shows the last four characters of a saved key. The normal read-only Studio can display these defaults.

In `config.yaml`, put project-wide settings under `defaults.modelSettings`:

```yaml
defaults:
  modelSettings:
    provider: openai
    auth: api-key
    model: gpt-5.6-sol
    keyEnv: QA_OPENAI_KEY
```

Set the value of `QA_OPENAI_KEY` in the QA root's `.env` or in the CLI environment. Without `keyEnv`, the runner looks for `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. Inline credentials in flow and config files are rejected. Subscription mode uses the selected CLI's existing subscription login. Codex runs on the host.

Each field resolves in ascending priority: built-in defaults, Studio defaults (`QA_MODEL_PROVIDER`, `QA_MODEL_AUTH`, `QA_MODEL_ID`), project `defaults.modelSettings`, nearest `_suite.yaml`'s `modelSettings`, flow `modelSettings`, then explicit CLI `--runtime`, `--model` and `--model-access` flags. For example, a flow can specify `modelSettings: {provider: anthropic, auth: subscription, model: sonnet}`. Process variables override matching `.env` names. When changing providers, select a compatible model and key variable. Known model families are checked locally. Availability of a custom model depends on the provider account.

| Local caller                        | Model selection                                                                                                                                                                                                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| QA actor                            | Effective flow model, otherwise the selected CLI adapter's default.                                                                                                                                                                                                   |
| Heal                                | Project `heal.model` when compatible. When healing uses the actor runtime, a missing or other-provider model inherits that flow’s model. Explicit Pi healing requires a model and API credentials.                                                                    |
| Judge, reviewer, failure classifier | Project `judge.localModel`, `reviewer.localModel`, or `classifier.localModel`, respectively. Each is an optional map keyed by `anthropic` and `openai`. A missing provider entry inherits the effective model of that flow. Each starts a separate tool-free session. |
| Issue draft generation and repair   | Project or Studio model defaults, with `draft --model` taking priority. Without configured defaults, draft uses its existing Pi team-key path and requires an explicit model.                                                                                         |

Set permissions with `chmod 600 .qa/.env`. In consumer projects, ignore `.qa/.env` and `.qa/.env.*` in Git. Model configuration uses `.qa/.env`; resource leases and target credentials use `.qa/.env.local`. Studio serializes writes with Linux `flock` and recovers an interrupted temporary file on the next write.

Gateway deployment aliases remain in `judge.model`, `reviewer.model`, and `classifier.model`. Explicit Pi healing uses its own credentials: `OPENAI_API_KEY` with `OPENAI_BASE_URL` when supplied, otherwise `ANTHROPIC_API_KEY` if there is no OpenAI key. OpenAI-compatible gateways may route arbitrary model families. Codex API-key sessions use OpenAI’s Responses endpoint directly. Codex subscription sessions use models in the installed catalog.

Local defaults apply to CLI and Studio runs. Queued server runs use the operator's credential resolver and team gateway configuration.

Inline credential detection recognizes provider prefixes and opaque legacy `sk-` keys with at least 32 payload characters. Short gateway credentials must also come from the environment. Their registered values are masked during runs.

### Per-attempt USD hard limit (local API keys)

Set `budget: { usd: 2, enforcement: hard }` to reserve funds before sending model requests. Omit
`enforcement` or select `reported` for the existing stop-on-reported-spend behavior. A retry starts
a new attempt with its own limit. Actor lanes, judge, reviewer batches, classifier (including
post-retry classification) and heal share the original attempt's allowance. Use API key authentication
and local host placement. Hard mode rejects subscription runs before model execution. Subscription
usage has no per-call USD charge.

Set `QA_BUDGET_PRICES` in the process environment or the private project `.env`. It is a JSON array.
Use the exact model ID sent over HTTP in the flow and in the price table. Set a concrete
Claude model in place of a CLI alias such as `sonnet`. All selected flows and role prices are
checked before the first stage starts. The following standard text rates were checked on
2026-12-22 against the [Anthropic pricing table](https://platform.claude.com/docs/en/about-claude/pricing)
and the [GPT-5.4 model page](https://developers.openai.com/api/docs/models/gpt-5.4).
Divide each per-million-token price by 1,000,000. For example, Sonnet input at $3 per million
is $0.000003 per token. Verify the prices for your account and gateway before using them.

```dotenv
QA_BUDGET_PRICES='[{"provider":"anthropic","model":"claude-sonnet-4-6","max_image_tokens":1568,"max_input_tokens":200000,"max_output_tokens":64000,"input_cost_per_token":0.000003,"output_cost_per_token":0.000015,"cache_read_input_token_cost":0.0000003,"cache_creation_input_token_cost":0.00000375},{"provider":"openai","model":"gpt-5.4","max_image_tokens":3001,"max_input_tokens":200000,"max_output_tokens":8192,"input_cost_per_token":0.0000025,"output_cost_per_token":0.000015,"cache_read_input_token_cost":0.00000025,"cache_creation_input_token_cost":0}]'
```

These examples restrict the accepted input to 200,000 tokens and exclude long-context
premiums, one-hour cache writes and non-standard service tiers. For image requests, also
configure `max_image_tokens` to a verified upper bound per image at every supported detail
level on that deployment. Claude 4.7 and later use up to 4,784 visual tokens per image; earlier models use up to 1,568. [Anthropic vision limits](https://platform.claude.com/docs/en/build-with-claude/vision). The GPT-5.4 example reserves 3,001 tokens per screenshot at the default `high` detail (2,500 patches × 1.2 plus one token for rounding). Use 12,001 only for screenshots sent at `original` detail. [OpenAI image token calculation](https://developers.openai.com/api/docs/guides/images-vision).

For an OpenAI-compatible gateway with `model/info`, replace the four
rates with `"pricing":"gateway"`. The plan snapshots the gateway prices before execution and
reuses them on retries. The exact alias must have unambiguous flat prices including cache rates.

For each request, the proxy bounds text and tool history by UTF-8 bytes, adds the per-image
ceiling and allows 1,024 framing tokens plus 32 per JSON container, with a minimum estimate of
2,000 input tokens. The flat-token contract requires a byte-based tokenizer and provider overhead
within these allowances. Opaque provider-side input references cannot be bounded locally.
When the bound exceeds `max_input_tokens`, the request is rejected. The proxy reserves that
request's bound at the most expensive input rate and caps generation at the affordable output
limit. Per-request output reservations normally use at most one quarter of the attempt limit. A larger explicit thinking minimum can use more. Lowering `max_output_tokens` reduces funds tied up in long or failed requests; it must fit at least one output token beyond any explicit thinking budget. If another
in-flight request could release enough funds, the proxy waits for settlement, client disconnect or proxy shutdown. Waiters hold no reservation. Confirmed exhaustion returns HTTP 402 and interrupts
the attempt with `errorReason: "budget"`. Completed failed steps retain their failure verdict.

Use a trusted deployment with a single execution per request, enforced output limits, and rates
that bound every accepted input, including cached tokens. Extra system prompts at a gateway,
variable surcharges, server-side tools and undocumented token expansion fall outside this contract.
Update the configuration when models, pricing, image handling or routing change. The actual
provider invoice can exceed the configured limit if those conditions do not hold.

The host routes Messages, Responses and Chat Completions over HTTP or SSE. The private upstream key
stays with the host. Children receive an attempt-scoped loopback URL and credential. Set
`ANTHROPIC_BASE_URL` (base before `/v1/messages`) or `OPENAI_BASE_URL` (usually ending in `/v1`)
for a trusted gateway. Unknown models and unsupported request parameters fail closed. The credential expires after one hour or when the host closes the proxy, whichever comes first. This limit covers framework model traffic on the trusted host;
consumer hook code and external tools with independent credentials have their own billing.

The CLI and `run.json` (`run.metadata.modelBudget`) show the limit, settled spend, outstanding
reservations and number of denials for insufficient funds. Settled spend uses a final gateway charge
or the cost of terminal tokens at the configured rates, whichever is higher. A cost-only response must report the full charge including upstream BYOK costs; a partial platform fee alone cannot enforce the guarantee. HTTP 400, 401, 404, 429 and 529 denote pre-generation rejection and release the reservation. Other provider failures, disconnects and streams without complete usage can leave
funds reserved. Later requests may use the remaining balance. Without authoritative usage a 5xx reservation cannot safely be released, even if this prevents further requests. A cancellation may still incur charges. Compare unresolved reservations with the
provider invoice. If the host dies before saving its final report, the final figures may be missing.
