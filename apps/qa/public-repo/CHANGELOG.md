# Changelog

## 0.1.0-alpha.6

- **Breaking:** Headless views now share Chromium per actor by default. Set
  stage `page.isolation` or flow `views.<name>.isolation` to `process` for per-view isolation.
- **Breaking:** Apply PostgreSQL migrations `0020_run_lease_wait` and
  `0021_shared_finding_evidence` before upgrading PostgreSQL-backed CLI and workers.
  From the repository root, run `pnpm --filter @corvo/qa db:migrate` with
  `QA_DATABASE_URL` set to the migrator role's connection URL. Alpha.5 workers can
  still insert findings after `0021` is applied.
- **Breaking:** Upgrade run readers (including Studio) together with the CLI.
  Older readers reject new lease and replay clock events or extended finding fields.
- **Breaking:** If an older run's scan receipt lacks a findings digest, rerun
  the flow and publish the GitHub issue from the new run.
- **Breaking:** Screenshot verification adds result trace v2 and CTRF `extra.openQa` v3.
  Update custom readers and use `readResultTrace` for both trace versions.
- Added a read-only Resources page to Studio settings for account pools, lease
  holders, recent account results, runs waiting for resources, and recorded spend.
- Added Anthropic and OpenAI API key support for local runs alongside subscription
  login, with model settings in Studio, project and flow configuration, and the CLI.
- Added optional per-attempt hard USD budgets for local API-key runs. Set
  `budget.enforcement` to `hard` and configure prices in `QA_BUDGET_PRICES`.
- Added `open-qa explore` for charter-driven web exploration with time, action, and
  optional USD limits, plus findings with screenshots and replay links in Studio.
- Added issue Markdown, regression flow YAML, and PR description exports from
  findings or failed steps in Studio and the CLI. GitHub issue creation requires confirmation.
- Redesigned Studio replay with a smooth cursor, click effects, camera zoom, shorter
  idle intervals, synchronized captions and steps, and before/after screenshot comparisons.
- Fixed focus and scroll restoration when returning to Studio Runs and preserved
  search input when results load from the cache.
- Fixed whole-page scroll restoration when seeking or crossing replay checkpoints.
- Aligned Studio and HTML report chapters with recordings using stage clock calibration.
  Playback continues with time-linked controls disabled when calibration is unavailable.
- Restored `:root` theme colors and font variables in Studio replay, including
  stylesheets updated during playback.
- Masked sensitive regions in Chromium screenshots, including exploration findings.
  Set `sensitiveSelectors` for custom regions. Studio flags unverified screenshots.

## 0.1.0-alpha.5

- Added result traces, suite acceptance criteria and coverage, and CTRF exports
  for runs and batches. Exports retain failed attempts that pass on retry.
- Added deployment provider registration, result event routing, and versioned
  project failure classification.
- Added audit history for repeat trials, model usage, and human reviews. Apply
  PostgreSQL migration `0019_trial_audit` before using the new PostgreSQL paths.
- **Breaking:** `FlowStatusStore.release?(flow, input: QuarantineRelease)` now
  accepts an evidence-based request and returns a `QuarantineReleaseResult`.
  Existing store implementations and callers must update their release handling.
  The CLI `quarantine release <flow>` requires `--generation` and `--group`.
  An optional `--reason` is recorded in the audit.
- PostgreSQL `run --repeat` automatically releases quarantine when the trial group
  meets the configured pass threshold. Overdue and legacy quarantines are eligible.
- Added typed browser trace, network, visual, and accessibility checks with
  Chromium device evidence and reviewed visual baselines.
- **Breaking:** Managed child windows stay on the opener's origin by default.
  Declare exact cross-origin destinations in the owner view's
  `popup.allowedOrigins`. Child windows close when their owner closes or disconnects.

## 0.1.0-alpha.4

- Redesigned Studio playback with a browser replay, timeline and step details.
- Added opt-in local flow runs in Studio, with environment selection, cost
  estimates, live progress and a stop control. Studio opens read-only by default.

## 0.1.0-alpha.3

Initial open-qa release: CLI, local Studio, agent adapters, browser stage and replay,
with verified packages and GitHub OIDC publication.
