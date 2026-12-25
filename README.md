# open-qa

Run browser and messaging QA flows with a local CLI, inspect artifacts in a
local Studio, or operate optional self-hosted API and workers.

Supported platform: **Linux x64 (glibc) only**. Other operating systems, CPU
architectures and libc variants are unsupported.

The next release train is `@open-qa/*@0.1.0-alpha.5` with npm dist-tag `next`.

## How to run

### 1. Install

You need Linux x64 with glibc, Node (the version in `.nvmrc`), pnpm 10.9.0,
Python 3 and `flock`. On Ubuntu or Debian, install the system packages first:

```sh
sudo apt-get update
sudo apt-get install -y git curl ca-certificates python3 util-linux
```

Install Node with [nvm](https://github.com/nvm-sh/nvm) or another installer. Then:

```sh
git clone https://github.com/Corvo-hq/open-qa.git
cd open-qa
nvm install # reads .nvmrc; skip this if you installed Node another way
npm install -g pnpm@10.9.0
pnpm install --frozen-lockfile
pnpm --filter @corvo/qa exec playwright install --with-deps chromium
```

`--with-deps` also installs the system libraries that Chromium needs and may ask
for your sudo password. After this step the example below runs offline.

### 2. Run the example

The example needs no model account, cloud, database or paid API:

```sh
pnpm qa validate apps/qa/examples/local-web --root apps/qa/examples/local-web
pnpm qa lint apps/qa/examples/local-web --root apps/qa/examples/local-web
mkdir -p "$HOME/.cache"
pnpm --filter @corvo/qa exec tsx examples/local-web/fake-run.ts "$HOME/.cache/open-qa-first-run"
```

Choose a fresh output path on every run. Both YAML and TypeScript flows visit an
invented workshop with a scripted agent and real browser, assertions, recording
and HTML reports. The command prints two run IDs and the path of each
`report.html`, which you can open offline.

### 3. Test your own site

A real run uses a model. By default that is Claude Code with your subscription
login, so install the [Claude Code CLI](https://code.claude.com/docs) and sign in
by running `claude` once. To use an API key or Codex instead, see
[model settings](apps/qa/docs/flow-schema.md#local-model-and-authentication-settings).

Create the QA directory. `.qa/` is ignored by Git in this repository:

```sh
pnpm qa setup --root .qa
```

Save your target as `.qa/config.yaml`:

```yaml
targets:
  local:
    url: https://example.com
    allow: [example.com]
```

Save a first flow as `.qa/home.flow.yaml`:

```yaml
key: home
name: Home page
story: A visitor opens the home page and sees its title.
actors:
  visitor: { views: [web] }
views:
  web: { surface: web, start: / }
steps:
  - do: Open the home page and wait until it has loaded.
    expect:
      - web.visible: { role: heading, name: Example Domain }
```

Replace the URL, the host in `allow` and the heading with those of your site. Then
check the setup and run the flow:

```sh
pnpm qa validate .qa --root .qa
pnpm qa doctor --root .qa
pnpm qa run .qa/home.flow.yaml --root .qa
```

`doctor` makes no model call and reports anything that is missing. If you use an API
key, ignore its subscription login check. `run` exits with status 0 only when the
flow passes. Runs with a model use your subscription quota or cost money.

### 4. Browse runs in Studio

```sh
pnpm --filter @corvo/qa-studio build
pnpm qa studio --root "$HOME/.cache/open-qa-first-run" --no-open
```

Use `--root .qa` for the runs of your own site. Open the private loopback session
URL printed by Studio. Keep run directories private and delete that exact example
directory when finished; no automatic expiry or upload occurs. See the
[example](apps/qa/examples/local-web/README.md) for retention, masking limits and
optional BYO credentials.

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

- [Comparison of open-qa with other E2E tools](https://github.com/Corvo-hq/open-qa/tree/experiment/e2e-comparison/experiments/e2e-comparison), with its own setup and run instructions.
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
