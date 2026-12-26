# Export and verify a public web scenario

Start the workshop with `pnpm --dir apps/qa exec tsx examples/local-web/playwright/serve.ts`. Copy `apps/qa/examples/local-web/playwright/help.flow.yaml` into your QA project and set its local target to the printed origin. From the repository root, run:

```sh
pnpm qa run .qa/help.flow.yaml --root .qa --target local --record-playwright --retries 0
pnpm qa playwright export <run-id> --root .qa --out tests/workshop
```

The recording uses one public web view. End each step with a note and a mismatch string. An empty mismatch means everything matched. A discrepancy becomes a finding. The exporter prints the notes so a reviewer can compare the account with the scenario. A click followed by a direct navigation in the same step is ineligible for export. A direct navigation requires an explicit, unconditional instruction naming its destination.

Actions use the recorded viewport and semantic target. Same-name controls use a measured unique landmark or a measured structural container. The exporter retains the text of an explicit wait. A destination assertion after a link click checks the exact URL. A typed `web.url` check preserves the recorder's substring match on the pathname for patterns starting with a slash and on the full URL for other patterns. A typed click trace must have a compiled click and a corresponding product assertion after the click. The model receives scenario requirements, the typed checks, the recorded operations, the final accessibility snapshots and the agent's notes. It supplies structured assertions. Review their expected outcomes and scope. A requirement ID records the proposed mapping and can still point to an insufficient check.

Export uses the local Claude Code login by default. Pass `--runtime codex` to use Codex. Each accepted assertion plan is saved with its run. Export to a new directory to reuse the plan. In the consumer project, install `playwright` and Chromium. Scenarios using `web.a11y` also need `@axe-core/playwright`. Keep the emitted support module with the spec. Set `PLAYWRIGHT_BASE_URL` to choose a different deployment.

```sh
npx playwright test tests/workshop/scenario.spec.ts
open-qa playwright verify tests/workshop/scenario.spec.ts --config playwright.config.ts --out proof.json
open-qa playwright verify tests/workshop/scenario.spec.ts --broken-url http://localhost:4201 --broken-url http://localhost:4202
```

## Reading a verification report

Verify accepts an authored or exported Playwright spec. The selected tests must each pass three clean repetitions with retries disabled. Setup projects run through Playwright's dependency mechanism and are excluded from the evidence counts.

- **Known broken deployments** provide the strongest evidence. The verifier changes the base URL and runs the whole spec on each supplied deployment. It checks that each selected test visited the designated origin and path and turned red. The JSON lists each test's result. Use a deployment whose defect is relevant to every selected test. A hard-coded URL or unrelated passing test leaves the deployment unverified.
- **Action omissions** measure whether the test depends on its interactions. For each observed state-changing Playwright call, the verifier suppresses that invocation and runs the whole spec. A failure at a subsequent assertion counts. When there are assertions before the next action, the failure must be at one of those assertions. A timeout on a later action with no intervening check is recorded as weaker evidence. A surviving or unattributed omission prevents a pass. Omitting a navigation can leave an empty page, so read the individual results when judging the importance of a particular action.
- **Assertion sensitivity** checks the matcher itself. The verifier waits for the original assertion to succeed before changing a matching DOM node or URL. If that cannot be done, it attempts inversion and labels it. A successful DOM change says that the assertion can observe that change. Inversion shows that the matcher executes. A test needs independent upstream evidence from an omission or known broken deployment. Inversion alone is insufficient. When multiple tests use one assertion helper, each test must register the targeted failure. An assertion inside a loop may be exercised several times; a targeted failure in one iteration does not establish sensitivity in every iteration.

The JSON and terminal summary include assertion locations, requirement text, omissions and individual deployment results. An exported step lists its requirements once and references them by number. An authored spec may attach `// Requirement: ["The workshop heading is visible."]` above an assertion. Otherwise the report uses the test title.

## Running safely in CI

Verify executes the spec, imports, fixtures, setup projects and Playwright configuration with the runner's environment and permissions. Use trusted code, disposable test data, a disposable deployment and credentials scoped to it. Keep secrets out of jobs that run code from forks. Each test runs three clean repetitions plus additional runs for the supplied deployments, actions and assertions. Every replay can send requests and trigger side effects.

Static checks help reviewers spot conditional assertions, swallowed errors, excluded tests, page replacement and local fixture mocks. Imports use the project's TypeScript resolution settings. Pass `--tsconfig` for a nondefault configuration. Runtime-generated imports, external packages, arbitrary JavaScript and untrusted authors are outside the assurance provided by this check. A spec or config can inspect its process environment. The verifier is intended for cooperative test authors.

## First-version scope

Recording supports single-view public web flows using semantic actions or a pixel hit on an identifiable interactive control. Unsupported actions, ambiguous targets, subframes, lifecycle hooks, unavailable recording evidence and unsupported typed checks are reported. Export currently supports URL, visible, images-loaded, accessibility checks without exemptions and successful clicks. Verification is tested against the repository's pinned Playwright version. Unknown matchers and call shapes may require manual review.

The [61-case workshop matrix](../examples/local-web/verify-cases/README.md) lists the measured results and individual false acceptances and rejections.
