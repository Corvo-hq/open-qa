# QA test resource budget

`@corvo/qa`, `@corvo/qa-stage` and `@corvo/qa-agents` each cap Vitest at two
workers, locally and in CI. The agents tests start SDK supervisors and native CLI
processes even though their model responses are local fixtures.
This limits only these workspaces' workers: other packages in the same
`turbo run test` (including web, agent-server and user-dashboard) still use their
own worker settings and compete for CPU. Turbo task concurrency is the other
layer, tracked separately in [PR 1174](../../../ARCHITECTURE.md).
That proposal is currently held pending host-load management; this cap alone does
not guarantee a green CI run under contention. It cannot reserve CPU against
other jobs or developer processes on the shared host.

One test file can start several Node processes or Chromium processes. Vitest's
default of available CPUs minus one counts workers, not their descendants. The
self-hosted CI runners share a host, so its advertised CPU count does not describe
the CPU time available to one job. Turbo can also run both workspaces together.
Keep the cap in the workspace configs so direct `pnpm --filter` runs use it too.

Tests still run in parallel, with no retries or global test timeout increase. Local
HTTP fixtures use ephemeral ports and unique temporary directories. Stage and
browser cleanup remains part of the assertions.

## Reproduce CPU contention

Use the Node version from `.nvmrc`, install dependencies with
`pnpm install --frozen-lockfile`, and install Chromium:

```bash
pnpm --filter @corvo/qa-stage exec playwright install --with-deps chromium
```

On Linux, choose two CPUs from `taskset -pc $$`'s allowed set. These examples use
CPUs 0 and 1. Run them sequentially, without another full-suite run on the host:

```bash
# Simulate a shared runner advertising 14 CPUs while receiving two CPUs of time.
taskset -c 0,1 pnpm --filter @corvo/qa test --maxWorkers=13

# Use the workspace cap under the same restriction.
taskset -c 0,1 pnpm --filter @corvo/qa test

# Exercise both process/browser workspaces concurrently, bypassing Turbo cache.
taskset -c 0,1 pnpm exec turbo run test --filter=@corvo/qa --filter=@corvo/qa-stage --force
```

The 13-worker run reproduced 5-second CLI and real-stage contract timeouts and a
3-second offline-report navigation timeout. The two-worker QA run passed the full
selected suite. Exact failures depend on scheduling; the first command is a diagnostic,
not a deterministic regression test. A worker cap bounds the load from these
workspaces. The two-workspace example excludes neighboring packages, so it does
not establish that a full-repository cold run will pass under contention.

## Failure injection must wait for readiness

The executor test that preserves both provisioning and cleanup errors freezes
its supervisor with `SIGSTOP`. The fixture writes a marker only after sending
that signal, and the test waits for it before aborting provisioning. A 300 ms
startup deadline used to race Node startup: if it expired first, the supervisor
was healthy and cleanup succeeded, so there was no cleanup error to aggregate.
The readiness marker is unique to the test and removed after cleanup settles.
This fault-injection case has a 15-second test budget: readiness can take 3 seconds,
cleanup escalation waits 20 + 50 + 1000 ms, and reaping the supervisor can take
another second. Those bounds total 5.07 seconds before filesystem cleanup or
scheduling delays, already exceeding the former 5-second test budget. The marker poll and disposal bounds remain unchanged.

## Browser setup is separate from expectation polling

The real-browser expectation fixture uses the same 5-second page timeout as the
other browser integration fixtures. Its former 1-second timeout also bounded
Chromium launch, so cold startup could fail before any expectation ran. This
caused `POST /views` to return 500 in PR run
[40173763776](../../../ARCHITECTURE.md).
Restricting the test to one CPU with competing CPU-bound processes reproduced
the failure; Playwright debug output showed `browserType.launch` failing at its
1-second limit. The page timeout also bounds browser actions, navigation and the
HTTP adapter; it is not a dedicated launch setting. The hanging HTTP request check therefore
uses a separate adapter config with its original 1-second timeout and no browser.
Successful and policy-blocked HTTP checks still run through the control API with
the browser fixture. Production defaults and expectation `within` values are
unchanged. The short polling-expiry tests still verify that the view remains usable after a failed expectation.

## Fakes must stand in for the real path

- E2B SDK fakes replace the API client or the SDK's entire HTTP transport before
  the SDK loads. Mocking global `fetch` alone does not intercept the SDK's Node
  transport, so the test would still reach the real one.
- Fake judge, reviewer and classifier completions echo the current input nonce,
  including on replay. A missing or mismatched nonce fails closed, so a fake with a
  fixed nonce only exercises the failure path.

## Fake clocks must wait for I/O readiness

The E2B lifetime integration fixture advances its clock only after each actor,
review, teardown, export or download delay is scheduled. Filesystem operations
settle while the fake clock is paused. A fixed number of fake ticks can finish
before real I/O schedules its next delay; awaiting the run then leaves that delay
frozen forever. Keep the readiness barriers rather than adding retries or raising
the test timeout.

## Reading CI failures

The run-command snapshot and report-failure cases use a 15-second test budget.
They persist real run files and events; snapshot cases also generate an offline
report, while report-failure cases execute two flows and up to four attempts.
Their assertions check persisted results and cleanup rather than a five-second
performance target. The budget lets those operations settle before temporary
directories are removed. Production deadlines, worker caps and other test
timeouts remain unchanged. No automatic test retries are enabled.

Inspect the failed task and test summaries, runner identity and overlapping job
intervals. Within a single Turbo test step, check whether other packages were
running too; limiting QA workers does not limit those neighbors. Use task durations
and cold/cache status to distinguish execution from log replay. A green Turbo
cache hit does not establish that a cold run passes under the current host load.

Read the failed-test summary before treating stderr as a failure. Failure-injection
cases can intentionally print errors such as `Gateway Timeout` or
`Replay browser deadline exceeded`; correlate each message with its case result
and stack before assigning a cause. Keep incident-specific run links and timing
evidence in the PR investigation rather than this general testing guide.

## Pi healing without real models

`pnpm --filter @corvo/qa-agents test src/pi --maxWorkers=2` uses fake RPC and the
pinned native Pi against loopback fake OpenAI/MCP servers. It proves exact QA-only
tools, forced built-in rejection, image forwarding, JSON/SSE, token/cost reporting,
blocked, cancellation and cleanup. `pnpm --filter @corvo/qa-stage test scripts/pi-bundle.test.ts`
checks the deployed bundle's extension generation. The replay-cache CLI test uses
a mocked Pi session against the real local renamed-button testbed; it verifies
config/model/credentials and report cost without a model request.

`pnpm --filter @corvo/qa test src/pi-heal-smoke.test.ts` runs the entire renamed-button
acceptance against a fake provider and fake `/model/info`, including native Pi's
default PATH command, real local browser/stage, cached tokens, zero/missing rates,
USD budget interruption and offline HTML cost. Each fixture has two deployments under
one alias; `x-litellm-model-id` selects the served deployment, including an unpriced
deployment alongside a priced alternative. It never uses a real key/model.
The fixtures explicitly unset `QA_DATABASE_URL`; a separate loopback TCP regression
sets an ambient database URL and proves the script rejects it with zero database
connections and no acceptance artifacts. `pnpm --filter @corvo/qa test
src/pi-heal-smoke.seed.test.ts` checks malformed MCP envelopes at the seed HTTP boundary.

### Local Pi healing acceptance (operator-run)

From the repository root after `pnpm install --frozen-lockfile`:

```bash
pnpm --filter @corvo/qa-stage exec playwright install chromium
export OPENAI_BASE_URL='https://<QA-LiteLLM-host>/v1'
read -rsp 'QA LiteLLM key: ' OPENAI_API_KEY
export OPENAI_API_KEY
# Replace only the base above. Use the QA key, never a product/staging key.
env -u QA_DATABASE_URL -u QA_HEAL_DISCORD_CHANNEL_ID QA_PI_SMOKE=1 pnpm --filter @corvo/qa smoke:pi-heal --model mimo-v2.6-pro --directory "$HOME/.cache/sample-pi-acceptance"
unset OPENAI_API_KEY
```

The key is read privately, not included in argv/config/artifacts. Use a QA gateway
and a vision-capable model alias available to that key. This spends API credits only
in the Pi healing phase. The script creates an isolated project, ephemeral loopback
testbed and local-host stage, seeds a real T1 cache through scripted QA MCP, renames
Sign in to Log in at the same URL, then invokes the ordinary Pi healing adapter.
It reads no repo dotenv/inventory, sends no Discord notification and uses no E2B or
staging. A configured `QA_DATABASE_URL` is rejected before creating artifacts or
starting any service: this standalone local acceptance must never inherit the
ordinary CLI's PostgreSQL flow-status adapter. The command above unsets it only
for the child process; the parent environment remains intact. Seed MCP JSON-RPC
envelopes/content are validated with Zod before reading tool-result text.
Limits are 50 actions / 3 minutes / USD 1 per attempt (USD stops on reported
usage, not a prepaid hard cap); a four-minute outer cancellation also cleans up the
stage, browser and Pi. Private artifacts remain in the printed directory on failure.

Expected last line: `PASS Pi healing, T1 pending v2, cost $<amount>; report: <path>`.
Open that HTML offline: the run passed, Self-heal passed, pending cache v2,
before/after screenshots and a six-place dollar cost must be present. The script
fails if any usage has unknown cost, even if the healing itself succeeds. Zero
rates legitimately pass with `$0.000000`. Delete the printed private project after
inspection; no shared project/config is changed.

Pi prefers the per-response `x-litellm-response-cost`. Otherwise it snapshots the
same gateway's `/model/info` once per session and calculates each message from the
unique deployment's input/output/cache token rates, selected by the response's
`x-litellm-model-id` matching `model_info.id`. A matching deployment with no rates
stays unknown. Only an absent or unmatched/non-unique id falls back to unambiguous
exact-alias rates. The native tool-surface suite also covers missing ids, unknown
ids, per-message deployment switches and header-cost priority. This is token-rate accounting, before
unreported discounts/margins/tool charges. Missing/invalid/ambiguous or unsupported
rates mean `Cost unknown`; do not substitute a bundled catalog, an alternative
zero-valued header or cumulative `x-litellm-key-spend`. Unknown prices remain absent
in recorded usage and visible as `costUnknown: true` in events/logs/reports.

The lower-level opt-in smoke is also available:
`QA_PI_SMOKE=1 pnpm --filter @corvo/qa-agents smoke:pi --model mimo-v2.6-pro --record <private-file>`.
It checks adapter behavior and records token/cost/unknown events; ordinary tests do
not invoke real models. Operator-run real-model acceptance remains separate from
the fake-provider checks above.

Draft generation: `draft-api.test.ts`, `draft-command.test.ts`, `draft-pages.test.ts`, `draft-smoke.test.ts`, engine
`draft.test.ts`, credential resolver, run-command and Studio catalog tests use scripted runtime,
fake gh output and fake stage; they never call GitHub, models or cloud services. The real model
smoke is `smoke:draft`, gated by `QA_DRAFT_SMOKE=1`, and reserved for an operator. See manual
for the command and the separate five-feature-issue first-run/accept evaluation.

Draft regressions include cross-suite/active YAML/TS key conflicts, concurrent publication,
early artifact/hook rejection, inherited registered hooks without executing their modules,
natural-language AC and source line diagnostics, exact headings, whole-word page matching,
configurable cancellation and cumulative known/unknown usage across failures and retries.

`draft-entrypoints.test.ts` runs all three real entrypoints (root `pnpm qa draft`, workspace
`qa draft`, and gated `smoke:draft`) with native Pi, an executable fake gh and a loopback fake
OpenAI provider. Child processes receive isolated HOME and only fake credentials. It checks
zero model tools, strict flow validation, all three artifacts and actual runtime usage. No real
model is called. Draft regressions also cover planner retries, Markdown/AC edge cases, mutable
suite defaults, fresh publication deadlines and best-effort rollback preserving the first error.

Draft boundary tables follow the [SQL contract](draft-sql-contract.md), including the review
probe sentences, quoted identifiers, SQL families and ordinary imperative prose across
title/body/qa.md/planner in both engine and publication tests. Uppercase SELECT/FROM and
explicit SQL syntax reject; `Select language from Settings;` and spaced parenthetical
explanations pass. Bare lowercase/title-case `select email from users;` and quote-only SQL without other markers are explicitly
labelled `limitation`, because this quality guardrail cannot distinguish them from UI prose.
The engine additionally varies SQL forms across casing, line layout and identifier quoting,
with expected limitations, plus natural-language cases across casings (uppercase SELECT/FROM
still rejects under rule 2a). Location regressions check original line numbers after
fence/comment removal, CRLF, multiple statements and blank-line boundaries. Quote-aware
cases cover inner FROM/semicolons, doubled quote escapes in all four quote forms, and
a second SQL SELECT immediately after ordinary Select prose. The four-entry tables
include the R7/R8 examples under the revised quote-only limitation, nested SELECT regressions,
quoted UI labels and contractions before SQL (three prefixes × six SQL forms). Apostrophes
between letters must never open or close quotes; diagnostics still point to the original SQL line.
`SELECT ';' FROM users;` and `select 'a from b', count(*) from users;` remain rejected.
Input rejection must start zero model sessions; planner rejection must never forward the
rejected text or start the generator.
API integration tables also verify rejection leaves no draft/bundle/review artifacts and valid
prose reaches the generator and saved bundle. Other regressions cover
pre-model and pre-publication refusal of drafts/\_suite.yaml, first-attempt budget constraints
from config/suite/tier defaults without hook disclosure, and nested AC line boundaries/comment trimming.
The native entrypoint fixture injects real SIGINT and SIGTERM immediately after publishing the first
hard link; both must report cancellation and remove every owned artifact/temp. Command tests check
signal forwarding and listener removal after awaited cleanup; rollback tests retain unlink-failure
coverage. SIGKILL/power loss cannot be cleaned up in-process; manual recovery is documented.

Consumer registry 檢查：`src/hooks/consumer.test.ts` 將公開範例複製到獨立暫存專案，驗證靜態 manifest、重複／未知名稱、越界路徑、factory mismatch 與 fake flow，並確認 host env 不繼承到 worker。`dependency-boundary.test.ts` 防止 framework 反向 import `.qa` 或帳號腳本。被測產品 登入、binding、webhook、inventory 的測試在 `.qa`，預設 `pnpm --filter @corvo/qa test`、`lint`、`check-types` 已串上 consumer 檢查；只查 consumer 時可使用 `test:consumer`、`check-types:consumer` 與 `lint:consumer`。這些測試不用真實憑證，不寄 OTP、不碰 staging。
