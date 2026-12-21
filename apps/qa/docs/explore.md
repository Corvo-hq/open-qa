# Exploratory web QA

Save a YAML charter in `.qa/charters/`. Give the agent a user goal and an observable risk. It chooses actions from the visible web UI and can report multiple issues. The [synthetic workshop charter](../examples/local-web/.qa/charters/workshop.yaml) covers a schedule button that does nothing and a missing help guide.

```yaml
name: Workshop help
mission: Find the workshop schedule as a new visitor. Check whether help controls reveal the promised information.
target: staging
startPath: /workshop-help
persona: newcomer
minutes: 5
steps: 24
```

`name` and `mission` are required. `target` defaults to `local` in `.qa/config.yaml`. Its URL is the starting point unless the charter supplies a `startPath`. To narrow the target allow list, supply exact hostnames in `hosts`, including the starting hostname. The stage enforces the target protocol, port and hostname policy for browser traffic. Set `readOnly: true` to apply the production read-only policy to any target. Protected targets retain the stage’s read-only request policy. The agent receives project guidance from `.qa/qa.md` and is instructed to skip documented side effects.

Choose a built-in persona such as `newcomer` (default), `keyboard` or `impatient`, or supply `.qa/personas/<name>.md`. The local CLI selects Claude Code or Codex using the same project model settings and credentials as `open-qa run`. In a project with the usual runtime login and Chromium installed, run:

```sh
pnpm qa explore .qa/charters/workshop.yaml --target staging --persona keyboard --minutes 5 --steps 24
```

The first limit ends exploration. The time budget defaults to five minutes (maximum 60). The action budget defaults to 24 tool calls (maximum 256), including observations, invalid calls and findings. After the last regular call, the agent has five seconds and two reserved calls to report findings. Successful tools include a remaining-step count. Cleanup flushes recording artifacts separately. The JSON result includes the run ID, stop reason, findings and any cleanup warnings. Findings do not set a pass/fail verdict. Tool or setup failures that prevent execution return a nonzero exit code.

For an inline mission, use `open-qa explore --charter "Find the workshop schedule"`. Set `--model-access env` and `--usd 0.50` for metered access with a dollar budget. The runtime receives the requested cap at startup. Exploration stops when reported cost reaches the cap. If a metered runtime omits a required price during a capped run, exploration stops with an error. Claude Code versions without native dollar limits rely on reported usage. Codex does not report prices or enforce a dollar limit, so exploration rejects Codex charters with a USD budget before starting the stage. Subscription login uses `--model-access login`. Select a model with `--model`; `model` and `usd` may also be set in charter YAML.

The published JavaScript API accepts the same overrides, an optional `AbortSignal`, and an optional stage-only agent runtime:

```js
import { explore } from "@open-qa/qa/explore";
const report = await explore(".qa/charters/workshop.yaml", { steps: 12 });
```

On a provisioned local runner, a weekly cron entry can invoke the installed command with an absolute path:

```cron
0 9 * * 1 /opt/qa/bin/open-qa explore /srv/site/.qa/charters/workshop.yaml --persona newcomer
```

The runner needs the same PATH, project configuration, browser and runtime access as an interactive run. Schedule another charter or persona by changing the arguments.

Each successful `report_finding` takes a view, severity, category, title, reproduction steps, expected behavior and actual behavior. The stage derives a per-run fingerprint from the page path, normalized title and semantic action target when available. Duplicate reports retain the earliest evidence and highest severity. The report in `.qa/runs/<id>/run.json` stores the first observation. Its top-level `findings` use `reproductionSteps`, `expected` and `description`. Their `eventSeqs` reference committed `events.ndjson` entries including nearby console and network diagnostics when present. Paths in `shots` are relative to `stage/`. The recording view and millisecond range in `replay` identify the rrweb clip from the most recent web action through the report. In Studio, open **Runs**, choose the exploration and follow the finding’s replay link.

Use `open-qa finding <run-id> --finding 1 --format issue` to print an issue draft for the first finding.

Run the synthetic acceptance test without a model account from a source checkout:

```sh
pnpm --filter @corvo/qa exec vitest run src/explore.test.ts --maxWorkers=1
```
