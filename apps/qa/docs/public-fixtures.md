# Public synthetic fixtures

The following source inventory defines the example and media set suitable for an
open-qa export. People, messages, account/event IDs, URLs, usage and costs are
invented. Protocol-shaped IDs and numbers exercise parsers; they do not identify
accounts or represent measured model charges. No private run is a source.

| Outputs / fixtures                                                                                                 | Authored source and reproduction                                                                         | Coverage / rights                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/qa-agents/src/{claude-code,codex}/fixtures/recorded-session.jsonl`                                       | `apps/qa/scripts/synthetic-fixtures.mjs`                                                                 | Selected adapter-consumed stream fields: init/tool/result/text, usage, blocked steps, pause/cancel and resume. Unused metadata and native event ordering are outside this fixture contract. Legacy filenames are retained for test imports. Native smoke tests stay separate and never overwrite these files. |
| `packages/qa-stage/src/fixtures/telegram/*.json`, `discord-messages.json`, `email-invitation.json`                 | Same generator                                                                                           | UTF-16 entities, blockquotes, reply/edit IDs, rate limits, URL and inert interaction buttons, MIME code/link masking and hostile HTML. All text and IDs are authored, including malicious test sentinels.                                                                                                     |
| `apps/qa/examples/local-web/data.json`                                                                             | Same generator; `server.ts`, flows and consumer registry in that example                                 | Invented workshop, account and event; real loopback browser recording with scripted model replacement.                                                                                                                                                                                                        |
| Report rrweb blocks, assets, events and HTML                                                                       | `apps/qa/src/report/testing/{fixture.ts,fixture-events.ts}`; `scripts/rebuild-report-fixture.ts`         | Authored DOM snapshots and mutations with fixed clocks. Hostile scripts, forms, URLs and `NEVER_EMBED_*` sentinels intentionally test isolation and exclusion of private stage files. The rectangles/SVG and CSS are authored here.                                                                           |
| Studio demo runs and multi-view rrweb                                                                              | `apps/qa-studio/scripts/{demo-data,run-fixture,multi-view-fixture}.mjs`                                  | Authored event/DOM data, actors, statuses and repair examples, not captured product sessions. `pnpm qa demo-data <new-directory>` rebuilds the demo root.                                                                                                                                                     |
| Studio repair thumbnails `scripts/demo-assets/{before,after}.png`                                                  | `apps/qa-studio/scripts/rebuild-demo-shots.mjs`                                                          | Local authored workshop HTML; system fonts, no upstream image. Illustrative repair, not a real model result.                                                                                                                                                                                                  |
| Canonical Studio screenshots, offline-report screenshot and `studio-replay.webm`                                   | `apps/qa-studio/docs/evidence/synthetic/`; `scripts/capture-synthetic.mjs` against a fresh local-web run | Locally captured synthetic app and Studio, zero external HTTP requests; `source.json` lists generator, browser version and SHA-256 of each asset. No customer/product page or real account.                                                                                                                   |
| `apps/qa/src/report/testing/fixtures/geist-latin.woff2`, `packages/qa-stage/src/fixtures/replay/geist-latin.woff2` | Existing bundled Geist test font                                                                         | Preserve adjacent `LICENSE.txt` (SIL Open Font License), including copyright and reserved name notices, with each copy. Do not replace the license with an invented attribution.                                                                                                                              |
| Studio UI and replay dependencies                                                                                  | Existing package/lockfile dependencies and `apps/qa-studio/src/ui/SHADCN-LICENSE.txt`                    | Retain upstream licenses/notices; see Studio `docs/ui-source.md`. This change adds no external image, logo or font.                                                                                                                                                                                           |

Historical ADRs and issue-numbered evidence directories are internal engineering
records. They are **outside this public media set**: do not copy them into a public
snapshot or relabel them as synthetic. Keep their original attribution/history
in the internal repository. Export only the canonical synthetic media above;
adding any other image, video or fixture requires an explicit source/rights review.

## Rebuild and verify

From the repository root, after installing dependencies and Chromium:

```bash
pnpm --filter @corvo/qa exec node scripts/synthetic-fixtures.mjs
pnpm --filter @corvo/qa exec node scripts/synthetic-fixtures.mjs --check
pnpm --filter @corvo/qa exec tsx scripts/rebuild-report-fixture.ts "$HOME/.cache/open-qa-report"
pnpm --filter @corvo/qa exec tsx examples/local-web/fake-run.ts "$HOME/.cache/open-qa-workshop"
pnpm --filter @corvo/qa-studio exec node scripts/rebuild-demo-shots.mjs
pnpm --filter @corvo/qa-studio build
pnpm --filter @corvo/qa-studio exec node scripts/capture-synthetic.mjs "$HOME/.cache/open-qa-workshop" "$HOME/.cache/open-qa-media"
```

Output directories must be new and their parents must exist. The JSON/JSONL
generator is deterministic and `--check` verifies every generated byte without
printing fixture contents. Browser captures are reproducible in content, but
timestamps, random run IDs, ephemeral ports, browser/font rendering and video
timing change bytes. Capture evidence includes hashes for that particular rebuild;
it does not promise identical PNG/WebM bytes across machines.

Verification commands (run suites sequentially, at most two Vitest workers):

```bash
pnpm --filter @corvo/qa-agents test
pnpm --filter @corvo/qa-stage test
pnpm --filter @corvo/qa test
pnpm --filter @corvo/qa-studio test
pnpm --filter @corvo/qa-inspect test
pnpm --filter @corvo/qa-replay test
pnpm --filter @corvo/qa-engine test
```

Adapter fake streams keep protocol assertions independent of paid model calls.
Stage tests cover password/known-secret masking, storage isolation and fake chat
transports. Report, inspect and Studio tests cover traversal/symlink rejection,
selected-resource reads, hostile DOM/CSP, hash checks and run-scoped access.
Local-web's integration test records both formats, checks the artifact scan and
opens the report offline. Existing engine tests cover recording disabled/default
selection, and CLI storage tests cover retention cleanup; no new recording
defaults are introduced.

## Artifact scope, access and retention

Recording is an explicit flow decision: local-web sets `record: [rrweb]`, and
`record: []` disables it. rrweb masks password controls and registered secrets;
ordinary text, non-password inputs, public account identities and canvas pixels
can remain visible. Use synthetic data even when masking is enabled. Screenshot
and video files require visual inspection; secret scanning has no OCR.

Each example output root is private (`0700` on creation), with per-run events,
metadata, recording chunks, asset index and standalone report. The demo does not
load `.env`, real credentials, sessions, cloud metadata or a shared database.
Stage's `private-config.json` in the report fixture is a deliberately fake
exclusion probe and must never be embedded in the report. Do not distribute a
whole unreviewed run directory. Inspect the report and recording; distribute
only selected synthetic assets and their source/license inventory.

Studio authorizes a loopback session and verifies project/run/view, paths,
regular files, sizes and hashes before serving replay inside its isolated
iframe. Offline HTML is a portable copy: anyone who receives it can read its
embedded content. It has no login, revocation or link expiration. Keep reports,
session bootstrap URLs and local roots private until reviewed. A fake run is
not an upload/share approval; the normal CLI's artifact sharing gate additionally
requires an unchanged successful scan receipt. The assembly here generates local
reports and intentionally does not publish them.

Local files have **no automatic retention job**. Delete the exact example root
and capture directory after use. `record.keep` governs engine/adapter retention
when configured; it does not establish local time-based deletion. Cloud retention
and access require a separately configured private adapter, lifecycle policy and
explicit budget. Nothing here creates cloud resources or incurs model charges.

When documenting a secret scan, record only the relative artifact location and
finding type (`known-secret` or `unscannable`), never the matched value, preview,
suffix or token hash. A failed/unknown scan blocks sharing; do not edit a receipt
to make it pass. See [masking and sharing](manual.md#秘密遮罩與分享阻擋) for supported
encodings and scan limits. Unknown secrets, visual text and arbitrary transforms
are not guaranteed to be detected.
