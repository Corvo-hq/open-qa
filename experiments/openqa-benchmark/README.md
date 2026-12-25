# open-qa regression benchmark

Program flows detected all **12 seeded UI defects** in both rounds, for **24/24 detection attempts** with zero false alarms. Over three rounds, YAML replay detected **4 of the 12 defects** each round (**12/36 attempts**), while same-host Playwright detected all **12 defects** each round (**36/36 attempts**). Replay reduced median run time and known model cost compared with program mode. Playwright ran fastest and used specs authored under different conditions, described below.

| Mode | Rounds | Runs | Detected | False alarms | Errors | Median wall time | Known model cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| open-qa program flows, agent | 2 | 72 | 24/24 | 0/48 | 0 | 79.89 s | $16.1965 |
| open-qa YAML flows, replay | 3 | 108 | 12/36 | 0/70 | 2 | 20.62 s | $7.8950 |
| Same-host Playwright L0 | 3 | 108 | 36/36 | 0/72 | 0 | 2.76 s | $0 in model charges |

The program-flow experiment ended after two complete rounds. The study decision was to skip round three. [Per-scenario results and receipts](results/summary.md)

## Design

We tested whether tools could catch a requirement-visible defect while accepting harmless UI changes. The matrix used six [BookStack](requirements.md#bookstackcreate_book) and six [Invoice Ninja](requirements.md#invoiceninjacreate_invoice) scenarios from WebTestPilot at `b3055bf`. Each scenario ran on an original build, a mutant with one seeded defect, and a benign variant with the expected behavior intact. A complete round has 36 cases. Each attempt starts from restored data and a fresh authenticated browser session.

The experimenter who created the benign variants had already seen the defects. Invoice Ninja's benign variants only replace text with synonyms, so the false-alarm results cover a narrow set of harmless changes. [Comparison harness known limits](../e2e-comparison/README.md#known-limits)

- **Program flows.** Pi with `Kimi-K3.1-Pro` carries out the steps anew on each attempt. TypeScript can capture and compare state across steps. Replay is disabled.
- **YAML replay.** The same model records actions on the original app once per scenario. Each scored run restores its recording before checking the page. A replay failure can hand control back to the agent. Recording and replay use the same origin and lane.
- **Playwright L0.** Frozen Playwright Test specs run against the same cases on the same machine without model calls. An AI agent wrote the specs, and both L0 authoring agents saw the benchmark's `ground_truth` once, including simple checks such as heading visibility. This differs from blind authoring for the open-qa flows. The results table excludes spec authoring costs. [Comparison harness known limits](../e2e-comparison/README.md#known-limits)
- **Browser Use 1.0.12.** A separate timing exercise uses the same model and the full requirement prompt on the 12 original cases. There were 15 launches, including three zero-request startup errors caused by Unix socket path length. The three cases were retried with a shorter work path. The 12 usable timings had a median of 89.46 s, p90 of 157.22 s, and maximum of 174.66 s. This arm provides timing data only.

### Blind authoring and freeze

The flow author received the requirement text and resettable original apps. The runner held the variant code and the answer key, including the requirement step where each defect first becomes visible. Both flow sets were frozen before scored use. The author also froze a step-by-step [YAML coverage inventory](yaml/coverage.json). The blind-authoring audit found no direct reads of the answer key or private inputs. Incidental branch references and a process listing appeared in tool output. The audit records were not published. The author tested altered original pages independently during development. Those checks did not change the frozen flow files.

The 24 delivered flow files are byte-for-byte identical to their delivery hashes. The runner verifies each SHA-256 before use. The scoring inputs and formulas were frozen separately. The runner checked injected and benign effects independently before scoring. See [authoring notes](NOTES.md) and the [frozen scoring manifest](runner/frozen-scoring.sha256).

### Scoring

The frozen [harness scorer](../e2e-comparison/analysis/summarize.mjs) uses the observed pass, fail, or error and the first visible defect step. A mutant failure at or after that step counts as a detection. An earlier failure is scored separately and remains in the sensitivity denominator. The scorer counts a mutant failure with an unknown step as a detection and records that count separately. An original or benign failure is a false alarm. Errors are excluded from both rate denominators and reported separately. Effective detection also requires two original passes for that scenario.

[`runner/scoring.py`](runner/scoring.py) is retained as a historical artifact. The published results and `publish.py` use the frozen `summarize.mjs` scorer.

open-qa used tier T1, typed checks, a 1280 × 720 viewport, zero automatic retries, and no judge. In T1 a passing run skips the reviewer. The reviewer can explain a failed check and cannot turn it into a pass. All 80 program-mode reviewer calls timed out. In YAML mode, 9 of 14 timed out. Independent evidence identified all 24 program-mode mutant failures as product defects. open-qa classified all 24 as `agent`. Scoring uses the check verdict and failure step, while adjudication records the cause separately.

Both YAML errors were third-round attempts at BookStack's update-book scenario, one original and one benign. The model stream ended after fallback and before a failed typed check. The original attempts are retained. Counting those two errors as false alarms would yield 2/72 for replay.

## Why YAML replay missed defects

The same four BookStack mutants failed in each replay round. The other eight required assertions that the available YAML checks could express only partially or could not express at all. Full coverage at the defect step caught 3/3 attempts. Partial coverage caught 9/21. Steps missing the main expectation caught 0/12.

| Missing check | Scenarios |
| --- | --- |
| Absence of a deleted item, panel, or recurring invoice | Delete book, disable quotes, stop recurring invoice |
| Compare lists before and after an operation | Create sort rule |
| Sum line items or read a value in a specific region | Create invoice, view invoice details, view quote details |
| Check row count and pagination | View products |

Program flows could express those checks and detected these mutants in both rounds. The two open-qa modes changed both the action mechanism and the assertions. The experiment cannot isolate the effect of replay alone. Replay completed 370 steps directly and used the agent for 120 steps, including 111 with an attempted replay. Across 108 runs, 48 were fully replayed and 60 used the agent for at least one step.

## Time, cost, and limits

Cost estimates use $2 per million uncached input tokens, $0.20 per million cached input tokens, and $10 per million output tokens. Ninety-one usage events lacked token counts across the two scored model arms. Their dollar amounts are lower bounds. At the stated rates, the known amount per effective detection was $0.675 for program mode and $0.658 for YAML replay. The 12 original YAML recordings added $2.6237 and 655.74 seconds of total wall time. The trial ledger records Kimi usage of $6.0085 for program-flow trials and $3.5055 for YAML trials. These figures exclude the Claude Opus 5.5 agent that authored the flows. The independent Browser Use timing exercise recorded $2.3117 of model usage.

Wall time starts after version setup and sign-in. It includes reviewer and classifier work. On the 24 program failures the median time to the failed check was 68.85 s and the median full run time was 273.31 s. The primary result table uses the frozen scorer's lower median for even sample counts. For original cases in round one, ordinary medians were 66.64 s for the program agent, 16.43 s for replay, 2.29 s for Playwright, and 89.46 s for Browser Use.

Replay, Playwright, and Browser Use used up to two simultaneous browsers, one per app, subject to a host load and memory gate. Another browser was active on the same host. Other host work could overlap program runs. Three-round agreement was 34/36 for YAML and 36/36 for Playwright. Program mode had two observations per cell, so three-round agreement is unavailable. The experiment covers two apps and requirements selected for visible regressions, with one model and runtime setup. Results apply to this matrix.

The confidence intervals in `openqa.json` treat repeated attempts on each scenario and variant as independent observations. Repetitions of the same case can be correlated, so the intervals can understate uncertainty.

## Reproduce the numbers

From the repository root:

```sh
python3 experiments/openqa-benchmark/runner/verify-results.py
(cd experiments/openqa-benchmark && sha256sum -c runner/flow-sha256.txt)
```

The verifier checks the complete run matrix, compares receipt verdicts with CTRF, and rebuilds the three confusion matrices from the receipts. It checks the run-level entries and the summary in [openqa.json](results/openqa.json). It runs offline without containers, model calls, or a browser.

## Recreate the execution environment

### Patch the public runtime base

The benchmark runtime was `115c428bf499bdac5fc87ded1df6ba4266b48d33`. Apply [the patch](runner/openqa-115c428.patch) to the public base `3e00e7386f5b9a7271c1cd1ab15075d73ba64fd8` in a separate worktree. Applying it with `git apply --index` was verified to produce tree `f074aee08dda9d1b47ce2d3710bcc2453acbf422`.

```sh
publication_repo="$(pwd)"
runtime_repo=/path/to/disposable-runtime-worktree
git worktree add --detach "$runtime_repo" 3e00e7386f5b9a7271c1cd1ab15075d73ba64fd8
git -C "$runtime_repo" apply --index \
  "$publication_repo/experiments/openqa-benchmark/runner/openqa-115c428.patch"
test "$(git -C "$runtime_repo" write-tree)" = f074aee08dda9d1b47ce2d3710bcc2453acbf422
git -C "$runtime_repo" commit -m 'Apply the benchmark runtime patch'
(cd "$runtime_repo" && pnpm install --frozen-lockfile)
(cd "$runtime_repo" && pnpm --filter @corvo/qa exec playwright install chromium)
```

The patched runtime uses Playwright 1.64.1 with Chromium revision 1248. The harness installation below uses Playwright 1.66.1 with revision 1260. Install Chromium from each environment so both browser revisions are available.

At the inspected `origin/main` tip `99a9af8`, the API-key and model-settings work from `788eafc` is present, including using Pi for healing with an OpenAI-compatible endpoint. The main agent still selects Claude Code or Codex. The stage still emits draft-7 tool schemas. The benchmark patch adds Pi for the main agent with explicit model selection, resolves the custom endpoint in the Pi process, and emits JSON Schema 2020-12 for the tool schemas. Those three benchmark changes are absent from the inspected main tip. The separate public `feat/local-pi-runtime` branch has its own main-agent Pi implementation.

### Prepare lanes and run

Use Linux, Node.js 24, pnpm, Python 3.12 or later with PyYAML, and Docker Compose. Browser Use also requires `uv`. For model arms, export `OPENAI_URL` and `OPENAI_API_KEY` for an OpenAI-compatible gateway serving `Kimi-K3.1-Pro`. The adapter maps `OPENAI_URL` to the runtime's `OPENAI_BASE_URL`. Choose a short, empty directory for the run workspace, since browser automation uses Unix sockets.

```sh
runner="$publication_repo/experiments/openqa-benchmark/runner"
export OQA_WORKDIR=/path/to/empty-workdir
python3 "$runner/prepare-frozen.py" "$publication_repo" "$runtime_repo"
(cd "$OQA_WORKDIR/owen" && npm ci && npx playwright install chromium)
git clone https://github.com/code-philia/WebTestPilot-benchmark "$OQA_WORKDIR/owen/.cache/benchmark"
git -C "$OQA_WORKDIR/owen/.cache/benchmark" checkout b3055bf
(cd "$OQA_WORKDIR/owen" && \
  for app in bookstack invoiceninja; do
    for lane in 0 1; do
      sut/up.sh "$app" "$lane"
    done
  done)
```

The setup above starts the app containers. The harness starts proxies when it runs, on BookStack 8100–8101 and Invoice Ninja 8200–8201. Before running any of the phases below, independently verify each mutant and benign variant using the public harness and the benchmark answer key. Save both screenshots for every scenario as `$OQA_WORKDIR/proof/<app>/<scenario>/<mutant-or-benign>/effect.png`. The runtime checks those files and the expected flow digest before executing a scored open-qa case. The lane harness resets the app between attempts and generates the signed-in browser state locally.

Missing proof or a browser setup failure can leave error receipts that the harness counts and skips on retry. Check the receipts after each phase. If setup failed, correct it and move the affected attempt directories outside the run output trees before rerunning the phase, including any `meta.json` and `.claim` entries. If a recording failed, also set aside its cache snapshot under `$OQA_WORKDIR/recordings/cache/<app>/<scenario>`.

In a fresh work directory, the default budget guard stops launching new model-backed cases at US$35 of tracked spend. The open-qa adapter aborts in-flight runs at US$39 of tracked spend. The scored runs, recording, and Browser Use timing exercise together accounted for about US$29 in known model usage. Missing usage and costs that vary between runs reduce the available headroom.

```sh
python3 "$runner/phase-run.py" agent 1
python3 "$runner/phase-run.py" record
python3 "$runner/timed-sequence.py"
python3 "$runner/phase-run.py" agent 2
```

For the separate Browser Use timing arm, install the pinned requirements and run the original-only phase. The retry command selects only zero-request startup failures with the documented socket-path error.

```sh
(cd "$OQA_WORKDIR/owen" && uv venv .venv --python 3.12 && \
  uv pip install --python .venv/bin/python -r tools/browser-use/requirements.txt)
python3 "$runner/phase-run.py" browser-use
# Run only after a socket-path startup error. Choose a short directory with mode 0700.
export BH_RUNTIME_DIR=/path/to/short-private-directory
python3 "$runner/phase-run.py" browser-use-retry
python3 "$runner/publish.py"
```

New reports go in `$OQA_WORKDIR/report/`. The checked-in [`openqa.json`](results/openqa.json) and [`summary.md`](results/summary.md) are curated for publication. Context fields such as `limitations` and `timedHostConditions.externalActivity` and the Markdown layout differ from freshly generated output. To reproduce the cause audit, review first-round program failures against their failed checks and recorded pages. Save the verified cause and its recorded evidence in each run's `cause.json` using the `truth` and `evidence` fields of the published receipts. The round-two adjudicator uses that reference and the new run's DOM capture. Cases without a reviewed reference remain pending in the cause audit.

The publication runner changes workspace and credential paths, the launch wrapper, handling of missing adjudication references, and report packaging. Scoring logic is unchanged. The wrapper uses a disposable copy of the pinned harness. Reproduction uses a portable phase sequence with one agent lane per app, and retains the one-browser-per-app timing cap. The historical scheduler, approval gates, and exact host workload are specific to the original run.

## Files and omissions

- `bookstack/` and `invoiceninja/` contain the frozen program flows. `yaml/` holds the frozen declarative flows and coverage ratings. `hooks/` and `config.yaml` provide suite configuration.
- `authoring.json`, `NOTES.md`, and `requirements.md` document authoring and coverage. The trial ledger retains usage counts and omits free-form diagnostics.
- `runner/` contains adapters, cache capture and restore, scoring and adjudication utilities, the runtime patch, and the verifier.
- `results/` contains the aggregate and verdicts, available usage and timing JSON, cause notes, recording receipts, and the Browser Use timing exercise. Playwright has no model usage or open-qa event timing files. Cause notes are present for adjudicated attempts.

About 1.4 GB of screenshots, recordings, HTML reports, and traces stayed out of the release. Browser profiles, raw replay caches, session files, and artifact links in CTRF are also omitted. Local file paths in published records are replaced with `<workdir>`. Fresh runs regenerate the browser data and replay caches locally.
