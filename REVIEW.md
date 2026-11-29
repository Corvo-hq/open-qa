# Owner release review

This is a review-only candidate. Every unchecked gate blocks publication.
Settings are recorded in SNAPSHOT_CONFIG.json; update the internal export's
single config and rerun instead of editing reviewed output by hand.

- [ ] Approve source/cutover SHA, exact allowlist, export digest and new initial commit.
- [ ] Owner selected npm scope, seven package basenames, CLI/Studio bins and first version.
- [ ] Confirm copyright owner: Corvo AI (酷沃科技股份有限公司); authorize all original code redistribution.
- [ ] Contribution policy selected: DCO.
- [ ] Test private security channel: [GitHub Private Vulnerability Reporting](https://github.com/Corvo-hq/open-qa/security/advisories/new) (preferred), or email support@corvoai.io.
- [ ] Maintainers assigned: Corvo-hq organization members: Yuankai619, jimmyhealer, marvelcn015, owen0806. npm-release requires approval by one Corvo-hq maintainer. The triggering maintainer may self-approve for now. Enable prevent self-review when a maintainer outside Corvo-hq joins.
- [ ] Confirm support/migration policy and configure the required reviewer environment.
- [ ] Review every source/build/sourcemap/archive finding without copying secret values.
- [ ] Sign visual/source/rights review of every media and binary entry.
- [ ] Review SBOM, third-party inventory and retained notices; resolve unknown rights.
- [ ] Approve fresh install/check/test/build/pack/clean-consumer evidence for exact bytes.
- [ ] Configure protected public repository and trusted publishing separately.

Signer / date: OWNER_SIGNOFF_PENDING
Export digest / initial commit: OWNER_SIGNOFF_PENDING
Seven tarball digests / evidence index: OWNER_SIGNOFF_PENDING
Decision and unresolved blockers: OWNER_SIGNOFF_PENDING

The review version is 0.1.0-alpha.0; first OIDC publication must use
0.1.0-alpha.1. Configure `dco` as a required main-branch status check.
