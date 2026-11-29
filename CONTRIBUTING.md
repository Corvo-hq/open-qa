# Contributing

Maintainers: Corvo-hq organization members: Yuankai619, jimmyhealer, marvelcn015, owen0806. npm-release requires approval by one Corvo-hq maintainer. The triggering maintainer may self-approve for now. Enable prevent self-review when a maintainer outside Corvo-hq joins. Contributions use the DCO
(Developer Certificate of Origin, https://developercertificate.org/).
Certify every commit with `git commit -s`; the read-only Public CI `dco` job
checks non-merge commits since the PR merge base. Each `Signed-off-by` trailer
must match that commit’s author or committer name and email. Use your own identity.
Maintainers must configure `dco` as a required main-branch status check; a missing
or mismatched sign-off blocks the PR.

Use the pinned Node/pnpm versions, install with the frozen lockfile, and run
`node apps/qa/scripts/public-ci.mjs checks` and `tests`. Add focused regression
tests next to changed behavior. Run a full `release-train.mjs dry-run` for package,
asset, import or build changes. Format changed files with Prettier. Keep the seven
packages in one exact-version release train.

Use synthetic data only. Never contribute credentials, personal login/session
files, private recordings, customer data or unlicensed media. Describe fixture
sources and reproduction steps, preserve third-party notices and review every
new binary visually. Report vulnerabilities using SECURITY.md rather than a
public issue. Changes should explain the problem, behavior and validation.
