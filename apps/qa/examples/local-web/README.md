# Local web example

This example runs an invented paper boat workshop on loopback. Avery Example,
`avery@example.test`, event IDs and the practice password are synthetic. It needs
Node (the repository's `.nvmrc`), pnpm and Playwright Chromium. Once dependencies
and Chromium are installed, every command below works without Internet access,
model subscriptions, credentials, a database or a cloud account.

Run from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter @corvo/qa exec playwright install chromium
pnpm qa validate apps/qa/examples/local-web --root apps/qa/examples/local-web
pnpm qa lint apps/qa/examples/local-web --root apps/qa/examples/local-web
```

Choose a **new** output directory, whose parent already exists:

```bash
pnpm --filter @corvo/qa exec tsx examples/local-web/fake-run.ts "$HOME/.cache/open-qa-workshop"
```

`fake-run.ts` starts the tiny HTTP app on an ephemeral `127.0.0.1` port and runs
both `workshop.flow.yaml` and `workshop.flow.ts`. The consumer's `fixture.seed`
registry supplies `vars.eventId`. A scripted agent issues a real `web_goto` through
the actor MCP gateway; it deterministically visits the confirmation page rather
than asking a model to choose a click. The browser, conductor, assertions,
recording, file store and HTML report generator are real. The app closes when the
run ends. The fake runtime has no model charge and does not inspect login files
or load an environment file. It rejects an existing output directory.

The command prints two run IDs and report paths. Open either `report.html` with
the network disconnected and seek to the end to see **Reservation confirmed**.
Reports embed the recording and need no running app. To browse the same artifacts
in Studio:

```bash
pnpm --filter @corvo/qa-studio build
pnpm qa studio --root "$HOME/.cache/open-qa-workshop" --no-open
```

Open the session URL printed by Studio, then Runs and either flow. Studio binds
to loopback and authenticates the browser session. Treat that temporary session
URL as private. Studio is read-only; it does not rerun the app or a model.

This is the repository's runnable assembly: `run.ts` uses the local CLI adapters
and resolves the consumer registry beside this README, where dependencies are
installed. Copied output files support validation and browsing; they are not a
standalone installed CLI project. `@corvo/qa`, `@corvo/qa-engine`, `open-qa` and
`open-qa-studio` are current workspace entry names. Public scope, binaries and
first version remain owner decisions. Override imports/commands when packaging
under different names; this example does not prescribe or change them.

## Studio replay demo

`replay-demo.ts` records a model-free, two-view run made for Studio's replay
player: a visitor fills in a booking form (including a practice password) and an
organizer refreshes the reservation list. Choose a new output directory, then
open it in Studio:

```bash
pnpm --filter @corvo/qa exec tsx examples/local-web/replay-demo.ts "$HOME/.cache/open-qa-replay"
pnpm qa studio --root "$HOME/.cache/open-qa-replay" --no-open
```

The player shows the cursor, an action label, a zoom toward the target and the
agent's narration. New rrweb recordings mask all form inputs, so typed text in
replay labels appears as `••••`. In older recordings, typed text shows as `••••` unless Studio can prove it went into
one plain field: the stage named that field, neither its name nor its recorded
attributes look sensitive, a complete recording covers the action, and the field
held exactly that text. Keys typed without a named field stay masked. **Before and after** opens the
action's stored screenshots, and with more than four views the other views show
their latest screenshot. Studio labels each screenshot whose masking is unverified, including
screenshots from older runs.

## Recording and cleanup

Both flows explicitly opt in with `record: [rrweb]`; use `record: []` for no
recording. rrweb masks form inputs and blocks configured sensitive elements. Ordinary page
text remains visible, so use invented data. The integration test scans the generated run and
offline report for the practice password, verifies both flows and checks that
replay makes no network requests. See [artifact policy](../../docs/public-fixtures.md#artifact-scope-access-and-retention)
for access, sharing and masking limits.

The output root is created with mode `0700` and contains flows, config, hooks and
`runs/<id>/` (events, metadata, stage recording/assets and report). It stays on
your disk until you delete that exact example output directory. There is no
automatic local expiry, upload or external sharing. Keep it on a private disk;
delete it after reviewing the example. A fresh directory is required for a rerun.

## Optional integrations

None are enabled here. If you extend your own consumer, supply credentials
privately at runtime; do not commit an `.env` file, session or message capture.

| Extension   | Placeholder / environment key names only                                                     | Minimum access and cost boundary                                                                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Telegram    | `QA_TELEGRAM_BOT_1_TOKEN`, `QA_TELEGRAM_GROUP_1_CHAT_ID`                                     | Dedicated test bot and private test group only; send/poll only there, bound retries and delete test messages.                                                                                                  |
| Discord     | `QA_DISCORD_BOT_TOKEN`, `QA_DISCORD_CHANNEL_ID`                                              | Test channel only; View Channel and Read Message History for observation, no administration.                                                                                                                   |
| Email       | `QA_GMAIL_ADDRESS`, `QA_GMAIL_CLIENT_ID`, `QA_GMAIL_CLIENT_SECRET`, `QA_GMAIL_REFRESH_TOKEN` | Dedicated test inbox; restrict OAuth scopes to the operations used and purge synthetic mail.                                                                                                                   |
| System      | `<TEST_DATABASE_URL>`, `<READ_ONLY_API_TOKEN>`                                               | Separate synthetic dataset; SELECT/read-only token scoped to selected resources, query/time/row limits.                                                                                                        |
| Cloud/model | `<TEST_PROJECT>`, `<PRIVATE_ARTIFACT_BUCKET>`, `<MODEL_API_KEY>`                             | Dedicated test resources; least privilege, private bucket, finite TTL, budget and lifecycle cleanup. Provider compute, storage and token charges apply; check your provider's current pricing before enabling. |

These names and placeholders are documentation, not working configuration. No
optional service is provisioned or contacted by the example. Any product login,
alert injection or deployment belongs to its consumer. The existing staging
testapp remains an internal consumer and is not this quickstart.
