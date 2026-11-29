# Public repository CI and release handoff

This directory is an **inert export template**. Snapshot tooling must retain
`apps/qa/public-repo/`, `apps/qa/scripts/public-ci.mjs`,
`apps/qa/scripts/release-*.mjs`, `apps/qa/scripts/release.test.mjs` and the existing
distribution scripts. Copy `workflows/*.yaml` to the public
snapshot's `.github/workflows/`, keeping filenames unchanged. Do not install these
release workflows in the source product repository. No workflow under that
repository's `.github/workflows/` is changed by this handoff.

The completed local rehearsal and artifact digests are recorded in
[verification/README.md](../../../REVIEW.md).

Keep the seven workspace paths, their tests and synthetic fixtures, Studio's copied
`src/ui` kit and build-tool dependency closure, `.nvmrc`, package-manager pin and
frozen lockfile. Keep the root `package.json` script
`"qa": "node apps/qa/src/cli.ts"`; CLI tests invoke that entry point. The export owner must run this CI against the final allowlisted
snapshot: local checks here do not prove that a future snapshot contains every
input. Source workspace names may retain their development scope; release
manifests use `release.json` instead. Do not export the source product's `.qa`,
secrets, workflows or runner configuration. `src/flow-ci.test.ts` in the CLI is a
source-product workflow contract: omit it from the snapshot. Public CI excludes
that one file, not a QA package or framework suite. Consumer tests run separately
in the source repository. Shared config/tool packages are build inputs only.

## PR checks

`ci.yaml` uses GitHub-hosted Ubuntu 24.04, Node from `.nvmrc` and frozen pnpm.
Permissions are only `contents: read`; checkout discards credentials. There are no
secrets, OIDC permissions, environment approvals, privileged follow-up workflows,
remote caches or model/cloud identities. Fork PRs run the same checks.

`public-ci.mjs checks` runs ESLint and TypeScript directly in all seven workspaces;
`tests` runs every workspace's Vitest suites plus `scripts/*.test.mjs`. Direct
commands avoid source-product consumer scripts. Studio's kit is covered by its own
lint/types/unit tests. Stage/report tests exercise Chromium with synthetic local
pages. Distribution acceptance builds Studio and replay, packs all seven **final**
public manifests, compiles a NodeNext consumer, runs program/fake/report/browser
checks and an isolated Studio-only pnpm install. No package exclusion inherited
from the source product's CI is used.

“Offline” means fake providers, loopback surfaces and disposable local databases;
registry, action, browser and Docker image downloads still need network. Docker,
Python, `flock` and Chromium are prerequisites on hosted Linux. Test jobs must not
be supplied BYO credentials. Linux x64 glibc is the initial artifact target; Studio
is platform-specific. Other platforms need separate artifact design/qualification,
not a second publish of the same name/version.

## One version, exact dependencies, verified bytes

`release.json` is the train's sole version/scope/bin/repository approval input.
`CHANGELOG.md` must have an exact `## <version>` heading. Before a release, submit
one reviewed change to both files. `1.2.3-rc.1` publishes under `rc`; `1.2.3` under
`latest`. All seven generated versions and internal dependency versions must match
exactly; development manifests remain private JIT workspaces. Unsupported semver
forms fail closed. Prerelease tags are limited to `alpha`, `beta`, `rc` and
`candidate`; other prefixes, including semver ranges such as `v2` and `x`, fail
before building or publishing. Approving a candidate never publishes it by itself.

Run without npm credentials, choosing a fresh directory on disk:

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/qa exec playwright install --with-deps chromium
node apps/qa/scripts/public-ci.mjs checks
node apps/qa/scripts/public-ci.mjs tests
node apps/qa/scripts/release-train.mjs dry-run "$HOME/.cache/open-qa/train-1"
```

The dry-run builds private candidates, validates all versions/dependencies, adds
public manifests with matching repository/provenance metadata, then packs and
clean-installs those exact final bytes. It never invokes `npm publish`, requests
OIDC or logs into a service. The `artifacts/` directory contains seven tarballs,
changelog and `release-index.json` (source commit, config, dist-tag, SHA-256 and
npm SHA-512 integrity). Keep that evidence, not the install trees.

Release is a manual dispatch **on the protected `v<version>` tag**, not a tag-push
hook. The read-only `verify` job repeats checks and dry-run; its success is required
before `publish`. Only `publish` has `id-token: write`, and it waits for the
`npm-release` environment. It downloads only this run's artifacts, checks their
commit/config/digests and embedded manifests, and publishes tarballs with lifecycle
scripts disabled. The OIDC job does not install project dependencies or rebuild.
It does install the exact npm CLI version (`npm@11.5.1 --ignore-scripts`) globally
for trusted publishing; that bootstrap is an explicit dependency-install exception.
All actions are pinned to reviewed commit SHAs with version comments, and automatic
package-manager caches are disabled. The digest check detects changed artifact
bytes, but does not establish builder independence: build dependencies can affect
both tarballs and their index. Reviewed source/lockfile and owner environment
approval remain part of the release trust boundary.
A false `publish` input is a read-only rehearsal and cannot enter the OIDC job.

The owner can review `verified-train` while approval is pending. Before each
publish, the script queries the exact registry version. Matching integrity and a
provenance URL skip publication and enter the receipt; a mismatch stops immediately.
Only missing versions are published. Existing `published.json` entries are validated
and preserved with atomic writes. Each successful publish is recorded immediately,
then checked for registry integrity and provenance.

Registry reads retry temporary 404s after publication, network/server errors and
missing attestations for up to 10 minutes, including query time. Delays start at
1 second, double up to 30 seconds and stay within the remaining deadline. Each
read has a process timeout of at most 15 seconds, capped by the remaining time,
and disables npm's nested retry. Authentication errors and integrity mismatches
fail immediately. Exhaustion reports the elapsed seconds and fails the job without
undoing a published version. `npm publish` itself is never automatically retried.
The publish job has a 90-minute limit: seven sequential package waits can use
70 minutes, leaving 20 minutes for setup, publication and receipt uploads. This
job limit is separate from the read-only verify job and environment approval.
`publication-receipts-<run_attempt>` retains each attempt for 90 days; archive it
with the index and changelog. The workflow does not create GitHub Releases or
require `contents: write`.

## Owner setup checklist (separate owner ticket)

All actual repository creation, scope ownership, publisher binding and first
publication belong to the owner handoff. The current scope/version/repository
are placeholders, `approved` is false, and publication is disabled by default.

- [ ] Approve the final snapshot, licenses, Linux x64 support, npm scope, bin and
      initial version. Set the exact case-sensitive `owner/repository` in
      `release.json`; the generated public `repository.url` must match GitHub.
- [ ] Copy the three workflows to `.github/workflows/` in the new public repo.
      Keep `.nvmrc` and pnpm pin. Verify all action SHAs/version comments and npm
      pin at setup; updates must retain reviewed immutable SHAs. pnpm/action-setup
      uses major 6, matching the source repository.
- [ ] Protect `main` and require Public CI. Protect `v*` tags with a ruleset that
      restricts creation to release owners and prevents updates/deletions. Tag
      only a reviewed commit on main; a protected tag alone does not prove ancestry.
- [ ] Create `npm-release` requiring approval by one Corvo-hq maintainer; the
      triggering maintainer may self-approve for now. Enable prevent self-review
      when a maintainer outside Corvo-hq joins. Disable admin bypass and allow
      **tags `v*` only** (not branches).
- [ ] Create `paid-smoke` with required reviewers, prevent self-review, disable
      admin bypass, and allow **branch `main` only**. Forks must not inherit
      credentials or get publisher bindings.
- [ ] Set repository variable `RELEASE_REPOSITORY` to that exact `owner/repository`.
      Leave `NPM_PUBLISH_ENABLED` unset until all package bindings and the dry-run
      are approved. Keep npm tokens out of repository/environment secrets.
- [ ] Confirm ownership/publish access for every row below. Configure each npm
      trusted publisher using the exact repository owner, repo name, workflow
      filename **`release.yaml`**, environment **`npm-release`**, and permission to
      publish directly. Do not configure the PR workflow or allow token fallback.
- [ ] Set `approved: true` in a reviewed metadata PR, choose the real version and
      changelog, tag its merged commit, then dispatch release with `publish: false`.
      In #1778, first prove the real tag ruleset makes `github.ref_protected` true:
      the `verify` job must actually run, not be skipped in an otherwise green run.
      Inspect seven tarballs, final manifests, digest index and clean-install results.
      This live check belongs to owner setup; do not weaken the protection guard.
- [ ] After bootstrap/bindings, enable `NPM_PUBLISH_ENABLED=true`; dispatch the next
      approved version with `publish: true`, then review the environment deployment.
      Verify seven registry versions, exact dependency versions, dist-tag and
      provenance attestations, and archive the receipts. Test a fork PR with no
      secrets and confirm its only job is Public CI before considering setup done.

Every package uses the **same** owner/repo, `release.yaml`, protected version tag
and `npm-release` environment; replace `<scope>` only after scope approval:

| npm package          | Required publisher                          |
| -------------------- | ------------------------------------------- |
| `<scope>/qa-engine`  | GitHub Actions / release.yaml / npm-release |
| `<scope>/qa-inspect` | GitHub Actions / release.yaml / npm-release |
| `<scope>/qa-replay`  | GitHub Actions / release.yaml / npm-release |
| `<scope>/qa-agents`  | GitHub Actions / release.yaml / npm-release |
| `<scope>/qa-stage`   | GitHub Actions / release.yaml / npm-release |
| `<scope>/qa-studio`  | GitHub Actions / release.yaml / npm-release |
| `<scope>/qa`         | GitHub Actions / release.yaml / npm-release |

**Bootstrap:** npm's publisher setup starts from an existing package's settings.
If a package does not yet exist, the owner must resolve that bootstrap separately:
use an owner-approved, reviewed prerelease train and interactive local npm login
with 2FA to create the packages, then configure their publishers. Do not put that
login/token into CI or silently downgrade the release workflow. Treat bootstrap
as a separate, irreversible publish approval; local bootstrap cannot claim GitHub
provenance. Use a new same-train version for the first OIDC release; never reuse a
published version. If policy requires provenance even on the bootstrap versions,
stop for an owner-approved npm-supported bootstrap path rather than bypassing it.

Current npm documentation requires Node >=22.14.0 and npm >=11.5.1; this workflow
uses `.nvmrc` (22.23.4) and npm 11.5.1. New publisher configurations must complete
their first successful publish within two days or be recreated. After successful
OIDC setup, require 2FA and disallow token publishing. These requirements were
checked on 2026-11-28; recheck before owner activation:
[npm trusted publishers](https://docs.npmjs.com/trusted-publishers/),
[npm provenance](https://docs.npmjs.com/generating-provenance-statements/),
[GitHub environment protection](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).

## Paid network smoke and cancellation

`trusted-smoke.yaml` is opt-in on protected main, with an explicit cost checkbox
and `paid-smoke` reviewer approval. It never runs on PRs or automatically during a
release. It has no npm OIDC. Configure only credentials for the selected smoke:

| Target   | BYO environment secret / variables                             | Cost and cleanup                                                                                                                                                                                                                                  |
| -------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| provider | `SMOKE_OPENAI_API_KEY`; `SMOKE_OPENAI_BASE_URL`, `SMOKE_MODEL` | Pi healing against a local synthetic page. 50 actions, 3 min / USD 1 per attempt and 4 min outer timeout; reported-usage budgets are not a prepaid cap. Use a metered compatible gateway so unknown cost fails acceptance. No subscription login. |
| e2b      | `SMOKE_E2B_API_KEY`; `SMOKE_STAGE_IMAGE_TAG`                   | Operator-owned ready template, 20-character image tag. Real E2B sandbox/browser/network costs; 120 s budget, finally-dispose, no template or cloud resource provisioning by this workflow.                                                        |

Both run inside a 15-minute job. On normal completion/cancel, the smoke handlers
stop local processes and dispose the E2B handle. Forced cancellation/SIGKILL may
skip finally blocks: the operator must inspect their E2B account for this run's
`qa-e2b-smoke` project/batch and kill any surviving sandbox, then check billing.
Do not kill another job's resources. Provider requests already accepted may still
be charged after cancellation. The ephemeral runner removes local artifacts;
smoke reports are deliberately not uploaded. This is an E2B cloud smoke, not
coverage of every optional cloud adapter. GCS/Secret Manager checks require a
separate owner-reviewed BYO recipe; never inherit a product service account.

Publishing is not transactional. Cancellation or registry errors may leave a
partial train; inspect `published.json` and registry integrity/provenance for
**all seven** packages, including the publish interrupted before a receipt was
saved. After resolving the failure, use **Re-run failed jobs** on the same workflow
run so the publish job downloads the original `verified-train` bytes and requests
owner environment approval again. Do not dispatch a new run or rebuild with
**Re-run all jobs** to resume that version. Registry integrity/provenance checks
recover entries even when a previous process stopped before saving its receipt;
existing matching versions are not republished. Missing provenance or a digest
conflict stops recovery. Receipts from earlier attempts remain separate artifacts.

The original verified artifact expires after 30 days. If it is unavailable, stop
for owner recovery or a new train; rebuilding does not guarantee the same bytes.
Do not auto-retry publication, unpublish, use a token fallback or move a release
tag. The owner records the incident and recovery decision.
Consumers should install only a complete verified train. Disabling
`NPM_PUBLISH_ENABLED` prevents new publishes; cancelling a job cannot revoke a
version already in npm.
