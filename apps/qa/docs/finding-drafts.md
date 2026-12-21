# Draft an issue or regression flow from a run

Use **Export draft** beside a finding or failed step in Studio to download issue Markdown, a regression flow or a PR description. The same exports work from local run artifacts with the CLI. Generation is deterministic and offline.

```sh
# finding:receipt:1 in a CTRF report means run receipt, finding index 1.
open-qa finding receipt --finding 1 > .qa/issue.md
open-qa finding receipt --step confirm --actor visitor --format pr > .qa/fix.md
mkdir -p .qa/drafts
open-qa finding receipt --finding 1 --format flow > .qa/drafts/receipt.flow.yaml
open-qa validate .qa/drafts/receipt.flow.yaml
open-qa run .qa/drafts/receipt.flow.yaml --target local
```

The shorthand `open-qa draft --finding finding:receipt:1` also prints the regression YAML.

Use the same file and target configuration on the affected and fixed application revisions. Check that the expected assertion fails on the first run and passes on the second. The flow starts as a T4 draft with production disabled. Review inputs, navigation, account prerequisites and the final assertion before accepting it.

## Reproduction and evidence

Stored findings can optionally supply ordered `reproductionSteps` and a plain-language `expected` result. PostgreSQL storage currently retains the original finding fields only. Legacy findings draw actions from the actor’s recorded history through the selected step. Typed web assertions are reused where available. A declared expectation or `--expected 'Receipt is visible'` becomes a judge criterion. For a finding without either, the judge checks whether its reported symptom is absent. A failed step lacking an assertion needs an explicit expected result. Use `--reproduce "Open Orders" "Read the receipt"` to supply missing actions or refine the sequence.

Issue and PR Markdown include a run report/replay reference, console levels and HTTP statuses. Evidence links resolve relative to the QA directory. To share existing artifacts, pass `--artifact-base https://example.org/qa/` (the directory above `runs/`). Exports do not upload files. Screenshot pixels can contain unmasked secrets. After inspecting the image, select **Include local screenshot links** in Studio or pass `--screenshots`. Raw console messages, URL queries, request bodies and typed field values are omitted. Review hostnames and URL paths, including one-time links, before sharing. Local paths are shown as text until an artifact base is supplied. Run-store secret masking also applies to action and finding text.

## Open a GitHub issue

```sh
open-qa finding receipt --finding 1 --github owner/repository
```

The CLI shows the draft and destination, then prompts for confirmation on an interactive terminal. Type `y` to submit with the locally authenticated GitHub CLI. Draft-only commands work without GitHub authentication. Pass the returned URL as `--issue-url <https-url>` on subsequent commands to link the issue in the regression story or PR description. The PR format produces Markdown for a developer to put in a PR.

Programmatic integrations can import `findingCommand` and the `IssueProvider` type from the CLI package’s `/draft` entry point and supply an adapter implementing `openIssue(repo, { title, body })`. A passing artifact scan is required to publish. The default confirmation prompt and publishing preview use stderr. Applications supplying the optional fourth argument must obtain explicit user consent in their own UI.
