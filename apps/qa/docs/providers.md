# Deployment providers

Install versioned TypeScript provider packages as part of the deployment. Set
`OPEN_QA_PROVIDER_MODULES` to a JSON array of absolute paths to their Node ESM
entry points. Compile TypeScript to JavaScript for deployments that run Node
without a TypeScript loader. Each entry point default-exports a `ProviderModule`.
Only trusted deployment configuration selects executable modules. Project files
select capability IDs through `views.<view>.surface`, `actors.<actor>.tools` and
`targets.<target>.access`. An empty deployment configuration uses open-qa's built-ins.

The examples use workspace imports. Public packages use the matching release train
under `@open-qa/*`.

```ts
import type { ProviderModule } from "@corvo/qa-engine";
import type { StageProvider } from "@corvo/qa-stage";

export default {
  apiVersion: 1,
  id: "demo-product",
  version: "1.0.0",
  surfaces: [{ id: "demo-panel", targets: ["preview"], placements: ["local-host"] }],
  tools: [
    {
      id: "demo-catalog",
      targets: ["preview"],
      placements: ["local-host"],
      commands: ["catalog_lookup"],
    },
  ],
  accessPolicies: [
    {
      id: "demo-access",
      targets: ["preview"],
      credentialKeys: ["DEMO_QA_TOKEN"],
      headers: ({ DEMO_QA_TOKEN }) => ({ "x-demo-qa-token": DEMO_QA_TOKEN }),
    },
  ],
  stage: (refs) => refs.map(({ kind }) => (kind === "surface" ? demoPanel : demoCatalog)),
} satisfies ProviderModule<StageProvider>;
```

`demoPanel` implements `ProviderSurfaceAdapter` with the same `name` as the capability,
`views`, `openView` and `closeView`. `demoCatalog` implements `SurfaceAdapter` with
actor-scoped tools. Adapter command names must match the declaration. Open-qa checks
actor ownership for view commands and permissions for MCP discovery and dispatch.
Respect request cancellation and keep private values out of adapter outputs.
The stage checks view URLs against the existing allowed origins before opening them
and when the adapter returns. Provider code runs with the deployment's privileges
and is responsible for its own outbound I/O under that policy.

API version `1` accepts lowercase IDs of up to 64 characters starting with a
letter and containing letters, digits or hyphens. Provider versions use
`major.minor.patch`, optionally followed by a prerelease suffix. Provider IDs,
IDs of the same capability kind, and command names are unique in a registry.
Built-in surface/tool IDs, the access policy ID `none`, and legacy `commit`, `pr`
and `discord` notification IDs are reserved. Pin deployments to the same version.
CLI compile resolves target and placement, then sends `{ kind, id, provider, version }`
references to the stage.
The stage resolves the exact same references before serving requests. Provider
paths, code, and deployment secrets are outside the capability references.

Custom stage surfaces and tools support non-production `local-host` execution.
The managed E2B image supports the built-ins wired into its published image. Rebuild
existing E2B stage images when updating to this release so the stage can read
the provider references. The standalone runner continues to reject `testapp` and
`desktop` during preflight.
For separate stage-only bundles, set `OPEN_QA_STAGE_PROVIDER_MODULES` on the local
executor's host. It overrides the module list passed to the child stage. Keep module
IDs, versions and stage declarations identical across both entry points. Load
notification providers in the worker only if their setup needs private credentials.

## Compatibility

The module `version` is an exact deployment pin. The registry compares the entire
version string, including any prerelease suffix. `apiVersion` identifies the module
contract. This registry supports contract version `1`. A change to required fields
or existing behavior that breaks a valid version `1` module requires a new API version.
Optional fields with backward-compatible defaults and new notification kinds that
projects explicitly route can be added within version `1`.

A notification provider that handles specific kinds should skip unfamiliar kinds
without side effects. A version `1` project route for an existing kind continues to
receive that kind when new kinds are added.

## Worker assembly

Load the same registry with `loadProviderRegistry()` or explicitly construct a
`ProviderRegistry` and call `register`. Pass it into `createJobExecution({ providers, ... })`
and use it in `prepare` when validating with `parseFlow` and compiling with
`compile(flow, source, { providers, target: { name, access, placement } })`. Pass
`protected: true` for protected targets. Use `actorPermissions(plan, providers)` on
the local stage's page policy. For a custom access policy, call
`resolveAccessBinding(providers, access, targetName, targetUrl, credentials)` from
`@corvo/qa/worker`. In `prepare`, set `stage.page.accessHeaders` to the returned
`accessHeaders` and include every value from the returned `secrets` in
`stage.redactions`. This is required for redaction in both the worker and stage.
The stage also masks complete header values automatically. A raw credential can
appear by itself in page content or logs, so it needs its own redaction entry
even when it is already part of a header value. Supply the same `stage` object
to worker options and `new LocalHostExecutor(stage)`. Missing capabilities,
incompatible versions and incompatible target policies fail before the worker
starts its engine.

Policies name the allowed targets and the environment keys they consume. The CLI
can read those keys from `.env.local` or the deployment environment. Header values
are forwarded only to the exact HTTPS target origin. A host allowlist can permit
other hosts without granting them credentials. Redirects away from the
credentialed origin are refused. Existing Cloudflare settings keep their format.

Choose header names dedicated to the access policy, such as `x-demo-qa-token`.
The stage replaces matching application headers on the credential origin and
strips them on other allowed origins. A policy that declares `authorization` can
therefore override the app's own authentication on the target or remove it from
requests to other allowed APIs.

CLI runs record provider identities in [execution snapshots](execution-snapshots.md)
and in offline report details alongside replay. The offline report reads captured
identities and artifacts without loading deployment code. Custom renderers own any
recording support they need. For per-project notification routes and the generic
webhook provider, see [batch result notifications](result-notifications.md).
