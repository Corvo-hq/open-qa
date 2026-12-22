# open-qa

Run browser and messaging QA flows with a local CLI, inspect artifacts in a
local Studio, or operate optional self-hosted API and workers.

Supported platform: **Linux x64 (glibc) only**. Other operating systems, CPU
architectures and libc variants are unsupported.

The next release train is `@open-qa/*@0.1.0-alpha.5` with npm dist-tag `next`.

## Five-minute local/fake quickstart

Use Linux x64 glibc, Node from `.nvmrc`, pnpm 10.9.0, Python 3 and `flock`.
Installation and Chromium download require network; the fake run needs no model
account, cloud, database or paid API. The five-minute target assumes dependencies
and a matching browser are already downloaded.

```sh
pnpm install --frozen-lockfile
pnpm --filter @corvo/qa exec playwright install chromium
pnpm qa validate apps/qa/examples/local-web --root apps/qa/examples/local-web
pnpm qa lint apps/qa/examples/local-web --root apps/qa/examples/local-web
mkdir -p "$HOME/.cache"
pnpm --filter @corvo/qa exec tsx examples/local-web/fake-run.ts "$HOME/.cache/open-qa-first-run"
```

Choose a fresh output path on every run. Both YAML and TypeScript flows visit an
invented workshop with a scripted agent and real browser, assertions, recording
and HTML reports. Open either generated `report.html` offline. Optional Studio:

```sh
pnpm --filter @corvo/qa-studio build
pnpm qa studio --root "$HOME/.cache/open-qa-first-run" --no-open
```

Open the private loopback session URL printed by Studio. Keep run directories
private and delete that exact example directory when finished; no automatic
expiry or upload occurs. See the [example](apps/qa/examples/local-web/README.md)
for retention, masking limits and optional BYO credentials.

Studio opens read-only by default. For a trusted project, add `--allow-run` to
the Studio command, open a flow, choose its test environment, and review the
budget, recording settings and CLI cost estimate before starting. Studio uses
the local Claude Code subscription runtime with one attempt. Protected targets
require the CLI. A run continues when the browser closes. Use **Stop run** or
shut down the launcher to cancel it. Reopening the run shows committed events.

Studio launchers share one execution lock per project root. A direct
`open-qa run` uses the usual resource leases independently of the Studio lock.
Add `.studio-run.lock` and `.studio-run.lock.*` to the project root’s
`.gitignore` (usually `.qa/.gitignore`). After an abrupt shutdown,
inspect the run ID in `.studio-run.lock`, its worker and resource leases before
manually clearing a stale lock. Stop first asks the worker to cancel. If it has
not exited after 15 seconds, Studio kills the worker and retains the lock.
Check the run’s agent CLI, browser processes and any external resource leases.
Wait for them to exit or release them before removing the lock.

## Exploratory web QA

Try the bundled fake-agent workshop with `pnpm --filter @corvo/qa exec vitest run src/explore.test.ts --maxWorkers=1` after installing Chromium. In a configured project, run `pnpm qa explore --charter "Find the workshop schedule" --target staging`. Open the run in Studio to inspect findings and replay the observed behavior. See the [charter format, API and scheduling example](apps/qa/docs/explore.md).

## Build, check and pack

```sh
node apps/qa/scripts/public-ci.mjs checks
node apps/qa/scripts/public-ci.mjs tests
node apps/qa/scripts/release-train.mjs dry-run "$HOME/.cache/open-qa-train-1"
```

Tests need Docker PostgreSQL and Chromium; no shared database is selected.
The dry run builds all seven packages, packs them and tests two clean consumers,
including installed CLI, program flows, reports and Studio. It never publishes.
Source workspaces retain private development names; registry names, version and
bins come from `apps/qa/public-repo/release.json`.
The release workflow allows 90 minutes for publishing: up to 10 minutes of registry
visibility waiting per package (70 minutes total), plus 20 minutes for setup,
publication and receipt uploads. See the [release workflow guide](apps/qa/public-repo/README.md).

For consumer-owned CI artifact gates and flow inspection, see the
[publication check and flow reader APIs](apps/qa/docs/consumer-readers.md).

## Reference

- [Draft issues, regression flows and PR descriptions from findings](apps/qa/docs/finding-drafts.md)
- [Architecture and ports](ARCHITECTURE.md), [flow schema](apps/qa/docs/flow-schema.md),
  [HTTP API](apps/qa/docs/server-api.md), [consumer hooks](apps/qa/docs/consumer-hooks.md),
  [deployment providers](apps/qa/docs/providers.md),
  [failure classification](apps/qa/docs/classification.md).
- [Acceptance criteria, result identity and CTRF export](apps/qa/docs/results.md).
- [Compatibility](apps/qa/docs/open-qa-compatibility.md),
  [distribution/platform support](apps/qa/docs/distributions.md),
  [optional self-hosting](apps/qa/examples/self-hosted/README.md).
- [Synthetic fixture provenance](apps/qa/docs/public-fixtures.md),
  [third-party inventory](THIRD_PARTY.md), [security](SECURITY.md),
  [contributing](CONTRIBUTING.md), [maintenance](MAINTENANCE.md).

Licensed under Apache-2.0. Third-party components retain their own terms.
Copyright 2026 Corvo AI (酷沃科技股份有限公司).
