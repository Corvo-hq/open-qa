# Support, credentials and costs

Maintainers: Corvo-hq organization members: Yuankai619, jimmyhealer, marvelcn015, owen0806. npm-release requires approval by one Corvo-hq maintainer. The triggering maintainer may self-approve for now. Enable prevent self-review when a maintainer outside Corvo-hq joins.
Supported platform: **Linux x64 (glibc) only**, with the pinned Node 22 version.
Node 24, macOS, Windows, ARM and Alpine musl are unsupported. Studio artifacts
are host-specific; never publish multiple architectures under one name/version.

All seven packages use one version and exact internal dependencies. Review the
compatibility contract before upgrading persisted runs or database schemas;
never rewrite applied migrations. Database cutover windows and rollback decisions
belong to the operator. Local CLI/Studio require no hosted service.

The fake quickstart incurs no model or cloud charges. Real agents use consumer
credentials and billing: API usage, subscriptions, browser VMs, storage and
network can cost money. Supply only the selected provider's credentials privately
at runtime, set finite budgets and clean up resources. Reported usage limits are
not prepaid caps. No credentials are imported or resources provisioned by install.
See the local-web example's optional integration table and cloud-credentials guide.

Changes to supported versions, dependency update cadence, security response
expectations, deprecation policy and migration windows require a reviewed change
and a new release check.
