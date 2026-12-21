# e2e tool comparison

Harness for the course experiment that compares open-source e2e tools with open-qa on
the [WebTestPilot benchmark](https://github.com/code-philia/WebTestPilot-benchmark)
(commit `b3055bf`). The plan and its research questions live in the team's plan doc.

| Level | Tool | Version | Oracle |
| --- | --- | --- | --- |
| L0 | Playwright Test | 1.66.1 | hand-written assertions (`tests/playwright`) |
| L1 | Playwright Test Agents via Pi | 1.66.1 / Pi 1.0.4 | generated spec, frozen (`tests/pw-agents`) |
| L2 | Midscene.js | 1.21.0 | `aiAct` + `aiAssert` per requirement step |
| L3 | Browser Use | 1.0.12 | the agent's own structured verdict, judge off |

Every AI tool uses `Kimi-K3.1-Pro` through the same OpenAI-compatible gateway
(`OPENAI_URL`, `OPENAI_API_KEY` in the repo-root `.env`). Cost is tokens × Moonshot list
price; the gateway reports no prices.

## Scenarios

`scenarios.yaml` lists the 12 requirements (6 BookStack, 6 Invoice Ninja) chosen after
screening all 52 benchmark bugs for detectability from the requirement text alone. It is
also the answer key (the step where each bug shows, the benign change): test authors don't
read it before their tests are frozen. The requirement text itself is
`.cache/benchmark/<app>/test_cases/<name>.yaml` (authors skip `ground_truth`).

## How a run works

Each app runs as several isolated lanes. Lane `n` of BookStack serves at
`http://localhost:810n` (Invoice Ninja: `820n`), each with its own containers
(`wtp-<app>-<n>`), proxy, version state and sign-in. `harness/run.mjs` runs
tool × scenario × version × repetition across lanes:

1. `sut/reset-<app>.sh` restores the lane's database to the benchmark's baseline + seed
   (Invoice Ninja also flushes Redis).
2. `harness/lib.mjs` signs in through the lane's proxy and saves a Playwright
   `storageState` that every tool starts from (Browser Use gets it through a CDP-attached
   Chromium whose start page is already open).
3. The version's script goes into the lane's state file; `sut/proxy.mjs` injects it into
   every HTML page. Mutants are the benchmark's own bug inside its `bug_injector.js`;
   benign changes are `variants/benign/` on top of `variants/benign/_lib.js`.
4. The tool writes `ctrf.json` (and `usage.json` for AI tools) into
   `results/runs/<tool>/<app>/<name>/<version>/<rep>/`; `meta.json` holds the expected and
   observed verdict, the requirement step it failed at, wall time and tokens.

`analysis/summarize.mjs` turns those into the confusion matrix, agreement across
repetitions, wall time and cost. A mutant failure before the bug's step counts as a
wrong-reason failure ("early"), not a detection.

## Setup

```sh
npm install
npx playwright install chromium
uv venv .venv --python 3.12 && uv pip install --python .venv/bin/python -r tools/browser-use/requirements.txt
git clone https://github.com/code-philia/WebTestPilot-benchmark .cache/benchmark
git -C .cache/benchmark checkout b3055bf
sut/up.sh bookstack 0 && sut/up.sh invoiceninja 0     # one lane each; add more for speed
```

## Run

```sh
# Author tools: try a spec against a fresh original app (lane 4 by default)
node harness/try-spec.mjs bookstack/create_book tests/playwright/bookstack/create_book.spec.ts 4
# L1: generate frozen specs with Playwright Test Agents' generator run by Pi
node tools/pw-agents/generate.mjs --lanes 1 --lane-start 0
# Scored runs: lanes 1-3 of each app, rep 1 for everything first
node harness/run.mjs --tool all --variant all --reps 3 --lanes 3 --lane-start 1
node analysis/summarize.mjs
```

Runs are claimed with a `.claim` directory, so several `run.mjs` processes on different
lanes share one queue; finished runs are skipped on restart.

## Known limits

- L0 specs were written by an AI agent given only the requirement text and the running
  original app, not by a person; its time is not a human authoring time. Both L0 agents saw
  the benchmark's `ground_truth` lines once (shallow checks such as "heading visible").
- Benign variants were written by the experimenter who had read the bugs. Invoice Ninja's
  are text synonyms only, because moving nodes React owns can crash the page.
- `invoiceninja/enter_payment` was replaced by `view_quote_details`: its bug waits for an
  "Unapplied" badge this build never shows after saving, so the mutant equals the original.
- BookStack's image is `linux/amd64`; on Apple Silicon it runs emulated.
