# Installable open-qa candidates

The source workspaces keep JIT exports for monorepo development. `build:distribution`
creates separate manifests whose exports point exclusively to ESM JavaScript and
`.d.ts`. Only these generated directories are release inputs; do not pack the
workspace roots. Candidates retain `private: true`; publishing requires an explicit owner-approved manifest change.
No package is published by these commands.

## Build and accept

Use the repository's `.nvmrc` and frozen pnpm lockfile. Build into a new directory
on disk, outside the checkout (large archives should not go in tmpfs):

```sh
pnpm install --frozen-lockfile
pnpm --filter @corvo/qa build:distribution --out "$HOME/.cache/open-qa/build-1"
pnpm --filter @corvo/qa verify:distribution "$HOME/.cache/open-qa/build-1" "$HOME/.cache/open-qa/consumer-1"
```

The verifier packs all seven directories, installs all seven tarballs together
with npm in the new consumer, audits standalone archive paths/content and original-scope
references, compiles a NodeNext TypeScript consumer, and validates a `.flow.ts`
program on every platform. Its sandbox run through the installed loader and worker
executes on Linux and fails if `/usr/bin/python3` is missing or cannot execute.
On other platforms the verifier prints an explicit “已略過” (skipped) message for
this step. It runs the
fake engine and local report, validates a flow with the installed bin, imports
server exports, bundles replay for a browser and stage for deployment, and opens
installed Studio with Chromium. It also installs Studio alone using pnpm with
`node-linker=isolated` and `hoist=false`, then runs the same browser checks. It uses synthetic data, no model credentials or
shared database. Install the matching Playwright Chromium first. Consumer
verification needs registry access and writes its own npm lockfile. A symlink test
is not acceptance. Its report test exercises internal adapters by installed file
URL; those paths are not public APIs.

Candidate options are `--scope @candidate --version 0.0.0-candidate.1 --bin candidate-qa`.
Defaults are the existing `@corvo`, `0.0.0`, and `open-qa`; none establishes the final
public scope, command name or first release. Studio's bin is `<bin>-studio`. Scope
mapping rewrites executable imports, dynamic workers and declarations. All seven
packages share exactly the same version, including exact internal dependency
versions: build, test and release them as one train. `--skip-studio` is for quick
local compilation only; it cannot pass full distribution acceptance or create an
installable release train. The CLI keeps its required Studio dependency to prevent
silently installing a partial train.

## Package and export boundaries

The candidate scope replaces `@corvo` in this table.

| Package             | Public entries                                                                                                                                                       | Runtime contents                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `@corvo/qa-engine`  | `.`, `/protocol`, `/testing`, `/package.json`                                                                                                                        | Engine ports, wire schemas, fake ports and ESM declarations; no host adapters                                                                 |
| `@corvo/qa-agents`  | `.`, `/pi-extension`                                                                                                                                                 | Agent adapters, Pi extension, Codex supervisor `.mjs`; SDKs stay external                                                                     |
| `@corvo/qa-stage`   | `.`, `/cli`, `/bundle`                                                                                                                                               | HTTP stage, runtime recorder, Gmail adapter, deployment bundle helper                                                                         |
| `@corvo/qa-inspect` | `.`, `/diagnostics`, `/vocabulary`, `/server`                                                                                                                        | Browser-safe projection/status; filesystem readers only under `/server`                                                                       |
| `@corvo/qa-replay`  | `.`, `/player`, `/resources`, `/isolated-surface`                                                                                                                    | Timeline, isolated player and rrweb dependency/CSS; bundle `/player` for a browser                                                            |
| `@corvo/qa`         | `/postgres`, `/credentials`, `/hooks`, `/server`, `/gcs`, `/worker`, `/draft`, `/explore`, `/leases`, `/operations`, `/publication-check`, `/flows`, `/results`; bin | CLI, migrations/journal, DB schema, hook worker, program worker and Python sandbox, supervisor, report JS/CSS, result export, problem matcher |
| `@corvo/qa-studio`  | `/cli`, `/demo`; bin                                                                                                                                                 | Launcher and synthetic demo generator; standalone/static/public/replay/font assets in an archive, version/protocol/hash manifest and licenses |

The Node-only [publication check and flow reader APIs](consumer-readers.md) let
consumers gate artifact uploads and inspect resolved definitions without deep imports.
The Node-only `./results` export builds [CTRF reports](results.md). The persisted trace
schema, CTRF extension schema and upstream CTRF spec each have an independent version.
Those versions follow the contract rules in the results guide and are independent
of the package release train version.

Other `src` and `scripts` files are implementation details, excluded from the
exports map. There is no wildcard entry and no TypeScript runtime loader needed
for framework code. `tsx` remains a runtime dependency for consumer-owned `.flow.ts`
and hook files. No extra React copy is bundled into a shared library: only Studio
owns React, inside its isolated standalone runtime. Node-only entries must not be
imported by browser bundles. The browser smoke checks `qa-inspect` together with
replay; it must not pull in filesystem readers.

Production manifests contain only public-registry dependencies and the seven
same-version packages. Workspace dev tools (`tsconfig`, ESLint config/plugin)
remain build-time inputs in this repository; neither they nor `status`, `email`
or product UI packages are installed by consumers. The generic status vocabulary
and Gmail adapter are covered by `THIRD_PARTY_NOTICES.md`. Maintainers review
licenses and approve publication before releasing a candidate.

## Runtime support and prerequisites

| Runtime               | Candidate support                                                                                             | Required preparation                                                         |
| --------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Node 22               | `>=22.23.4 <23`; build and acceptance baseline                                                                | Use `.nvmrc`                                                                 |
| Node 24               | `>=24.0.0 <25`; compatible ESM contract, separate runtime smoke required                                      | Use an up-to-date Node 24                                                    |
| Linux x64, glibc      | Full acceptance target                                                                                        | `tar`, util-linux `flock`, `/usr/bin/python3`, Chromium system dependencies  |
| Linux arm64, glibc    | Source/native dependencies support it; rebuild Studio and run full acceptance on host before release          | Matching native addons and browser                                           |
| macOS x64/arm64       | Library/Studio candidates require a host build and verification; Linux seccomp program sandbox is unavailable | `tar`, browser; program-flow execution is not supported                      |
| Windows / Alpine musl | Not supported by this release candidate                                                                       | POSIX supervisors/flock and native/standalone compatibility are not verified |

Studio manifests and npm `os`/`cpu` restrict each artifact to its build OS/arch.
There is one platform artifact per candidate version, not a universal tarball.
Never republish another architecture under the same registry name/version; a
future multi-platform release needs platform packages or distinct versions before
publication. This ticket only creates local candidates. Rebuild on each target;
no cross-compilation or ABI guarantee is implied. Native `sharp`, libSQL and SDK
binaries remain registry dependencies (or traced standalone dependencies), never
flattened into one JavaScript file. Linux musl needs separate qualification even
when OS/arch match.

Install browsers with the installed stage dependency's Playwright CLI, for example
`npm exec -- playwright install --with-deps chromium` on a clean consumer. Browser
binaries are not in the tarballs. `open-qa setup` can install Chromium for CLI use.
Only install/login to Claude Code or Codex when selecting that adapter; fake runs,
validate, reports and Studio require no model login. Pi's SDK is a public dependency;
model credentials, E2B tokens and optional GCP/PostgreSQL configuration are supplied
by the consuming project only when that provider is selected. No automatic cloud
setup, shared database migration or credential import happens on package install.

Studio never runs Next build or scans a checkout/lockfile after installation. It
verifies its archive hash/protocol/platform, extracts to a private temporary
subdirectory under `~/.cache/open-qa/studio`, starts its own loopback child, and
removes that directory after shutdown. SIGKILL/OOM cannot run cleanup; after all
Studio processes have stopped, users may remove stale `runtime-*` directories from
that cache. Automatic stale-directory deletion is not implemented. A missing/damaged manifest or archive fails
closed. The archive preserves traced dependency links that npm pack would otherwise
omit; build also copies dependency LICENSE/NOTICE files and font licenses. Packaging
uses a separate staging copy, rejects `.env*`/fixtures/testbed, removes the build
checkout path from text assets, and maps compiled package metadata to the candidate
scope. The launcher declares its own `yaml` dependency outside the archive. Demo
assets are synthetic and remain owned by the examples/fixtures workstream.

## Two-repository iteration

Keep the framework checkout and consuming product checkout separate. Rebuild into
fresh directories whenever framework sources change, then install all seven tarballs
in the product; this resolves third-party dependencies as well as the release train:

```sh
# Framework checkout: choose new build/consumer directory names for each iteration.
pnpm --filter @corvo/qa build:distribution --out "$HOME/.cache/open-qa/dev-2"
pnpm --filter @corvo/qa verify:distribution "$HOME/.cache/open-qa/dev-2" "$HOME/.cache/open-qa/check-2"
# Product checkout: the verifier left the seven tarballs in check-2.
npm install --no-save "$HOME/.cache/open-qa/check-2/"*.tgz
```

Plain directory installs and `npm link` can create only a symlink without installing
third-party dependencies in the linked directory. Do not link raw generated build
directories. For optional link iteration, use the seven installed package directories
under the verified consumer's `node_modules` as link sources: run `npm link` in each,
then `npm link <all seven scoped names>` in the product. Keep that verified consumer
and its dependency tree in place while links exist. Relink all seven after each build;
never mix versions or link a `--skip-studio` build.

A watcher must serialize builds into fresh directories and update the consumer only
after success. For example use `watchexec --watch apps/qa --watch packages/qa-engine
-- <your build wrapper>`; the wrapper chooses fresh output directories and runs the
build/verify/install sequence above. Add every workspace you edit, including Studio.
The watcher is optional developer tooling, not a runtime dependency. Remove links
and rerun `verify:distribution` with a fresh consumer before review or release;
linked sources can conceal missing exports, files and dependencies.

## Public CI and release handoff

The [CI and release guide](../public-repo/README.md) covers hosted PR
checks, same-version metadata/changelog, final public-manifest clean installs,
digests and protected npm OIDC publication. `release-train.mjs dry-run` prepares
public manifests only in its new output directory and verifies the final tarballs;
ordinary `build:distribution` candidates remain private. Maintainers complete
the release checklist before enabling publication.

## Optional self-hosted services

The [synthetic self-hosted recipe](../examples/self-hosted/README.md) consumes this
complete candidate train via tarballs and a generated npm lockfile. It includes
separate API/worker processes, explicit packaged migrations, loopback PostgreSQL,
signed access, disk artifacts, health/shutdown and isolated restart/cancellation
acceptance. Prepare it with `node apps/qa/scripts/prepare-self-hosted.mjs <build>
<new-consumer>` from the repository root. CLI/Studio defaults stay local; real
cloud adapters, identity, billing and retention are consumer-owned opt-ins.
