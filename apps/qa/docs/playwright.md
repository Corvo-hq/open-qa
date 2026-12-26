# Export a public web scenario to Playwright

Start the local workshop with `pnpm --dir apps/qa exec tsx examples/local-web/playwright/serve.ts`. It prints a loopback origin. Copy `examples/local-web/playwright/help.flow.yaml` from the CLI workspace into your QA project and set its local target to that origin. From the repository root, run the following commands.

```sh
pnpm qa run .qa/help.flow.yaml --root .qa --target local --record-playwright --retries 0
pnpm qa playwright export <run-id> --root .qa --out tests/workshop
```

The recording uses one browser view and a fresh agent session. The agent ends each step with a note and a mismatch string. An empty mismatch means the observed journey matched the instruction. A discrepancy becomes a finding. Export requires a passing run, the new recording evidence and a mapping from every story and step requirement to an assertion. A direct navigation that bypasses an existing link requires explicit, unconditional permission for that destination.

The exporter uses the local Claude Code login by default. Pass `--runtime codex` to use the local Codex login. The assertion writer receives the scenario, typed checks, recorded operations, end-of-step accessibility snapshots and notes. It returns structured checks at recorded action boundaries. The compiler generates the executable statements and saves the accepted assertion plan with the run. A repeated export reuses that plan. Export writes to a new directory and prints the spec path, elapsed milliseconds and model usage.

In the consumer project, install `playwright` and its Chromium browser. Scenarios with `web.a11y` also require `@axe-core/playwright`. Keep the generated support module beside the spec. The spec uses the recorded origin by default. To point it at a different deployment, set `PLAYWRIGHT_BASE_URL` to that origin.

```sh
npx playwright test tests/workshop/scenario.spec.ts
open-qa playwright verify tests/workshop/scenario.spec.ts --out workshop-proof.json
```

## Verify a spec from another author

Run the verify command from the Playwright project, or pass `--config playwright.config.ts`. The verifier reads the selected spec and relative TypeScript or JavaScript imports. It rejects excluded tests, error suppression, potentially mocked routes and tests that execute no assertions. It runs the selected file three times with retries disabled. Each mutation then runs in a separate Playwright process using the project's installed runner. The verifier requires the failure on the tagged matcher and rejects unrelated failures. It leaves the original spec on disk intact.

The report includes clean runs, source requirements, assertion locations, injection methods and the observed failures. A spec can attach source language using a line comment such as `// Requirement: ["The workshop heading is visible."]` immediately before an assertion. For an unannotated spec the report uses the test title. A DOM or URL mutation supplies product-state evidence. An inversion proves only that the matcher executes and is labeled weaker. A surviving mutation fails verification. Review the mapping and expected values before adopting a spec in CI.

## First-version scope

Recording supports a single public web view and semantic actions. A coordinate click is eligible when its hit element resolves to a unique semantic locator. Unsupported actions, subframes, ambiguous locators, lifecycle hooks and unavailable evidence require review. Supported typed checks are URL, visible, images loaded, accessibility without exemptions, and an observed click. The static checks are conservative around routing and exception handlers. Generated helpers, custom matchers, conditional tests and other Playwright versions can produce unverified assertions. The proof runner is exercised against the repository's pinned Playwright version. Both clean tests and mutations execute the supplied test project with its configured permissions.
