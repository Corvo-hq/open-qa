# Changelog

## Unreleased

- **Breaking:** `FlowStatusStore.release?(flow, input: QuarantineRelease)` now
  accepts an evidence-based request and returns a `QuarantineReleaseResult`.
  Existing store implementations and callers must update their release handling.
  The CLI `quarantine release <flow>` requires `--generation` and `--group`.
  An optional `--reason` is recorded in the audit.
- PostgreSQL `run --repeat` automatically releases quarantine when the trial group
  meets the configured pass threshold. Overdue and legacy quarantines are eligible.

## 0.1.0-alpha.4

- Redesigned Studio playback with a browser replay, timeline and step details.
- Added opt-in local flow runs in Studio, with environment selection, cost
  estimates, live progress and a stop control. Studio opens read-only by default.

## 0.1.0-alpha.3

Initial open-qa release: CLI, local Studio, agent adapters, browser stage and replay,
with verified packages and GitHub OIDC publication.
