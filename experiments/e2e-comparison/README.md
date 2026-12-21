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

## How a run works

`harness/run.mjs` runs one tool × scenario × version × repetition at a time:

1. `sut/reset-<app>.sh` restores the database to the benchmark's baseline + seed.
2. `harness/lib.mjs` signs in through the proxy and saves a Playwright `storageState`
   that every tool starts from (Browser Use gets it through a CDP-attached Chromium).
3. The version's script is written to `results/.variant.json`; `sut/proxy.mjs` injects it
   into every HTML page. Mutants are the benchmark's own bug for that requirement inside
   its `bug_injector.js`; benign changes come from `variants/benign/`.
4. The tool runs and writes `ctrf.json` (and `usage.json` for AI tools) into
   `results/runs/<tool>/<app>/<name>/<version>/<rep>/`, with `meta.json` holding the
   expected and observed verdict, wall time and tokens.

`analysis/summarize.mjs` turns those into the confusion matrix, agreement across
repetitions, wall time and cost.

## Setup

```sh
npm install
npx playwright install chromium
uv venv .venv --python 3.12 && uv pip install --python .venv/bin/python -r tools/browser-use/requirements.txt
git clone https://github.com/code-philia/WebTestPilot-benchmark .cache/benchmark
git -C .cache/benchmark checkout b3055bf
docker compose -p wtp-bookstack \
  -f .cache/benchmark/bookstack/environment/docker-compose.yaml \
  -f sut/bookstack/compose.override.yaml up -d --build --wait
node sut/proxy.mjs --state results/.variant.json   # keep running
```

## Run

```sh
node harness/run.mjs --tool playwright --variant all --reps 3
node harness/run.mjs --tool midscene --tool browser-use --scenario bookstack/create_book --variant mutant
node analysis/summarize.mjs
```

Finished runs are skipped, so an interrupted batch can be restarted with the same command.

## Known limits

- The pilot covers two BookStack requirements; the plan calls for 12 across two apps.
- The pilot's L0 specs and benign variants were written by one person who had read the
  benchmark; the scored runs need them written per the plan's separation rules.
- BookStack and PrestaShop images are `linux/amd64`; on Apple Silicon they run emulated.
  Scored runs belong on one x86-64 Linux host.
