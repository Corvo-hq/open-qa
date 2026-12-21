# Changelog

## Unreleased

- Added a read-only Resources page to Studio settings: account pools, lease holders,
  recent results per account, runs waiting for resources, and recorded spend. Apply
  PostgreSQL migration `0020_run_lease_wait` before upgrading a CLI or worker that
  uses PostgreSQL; without it their run writes fail. Local file mode is not affected.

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
