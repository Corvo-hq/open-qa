# Playwright verification workshop

The 61 cases exercise the public Orders workshop. Its healthy variant saves three orders and links to the details page. The faulty variant fails the save, returns an empty list and sends the details link to another page. The page title remains unchanged. Each case runs directly on both variants and through the verifier. No model or external service is required.

From the repository root, run the complete measurement or select cases by name:

```sh
pnpm --dir apps/qa exec node --import tsx examples/local-web/verify-cases/measure.mjs ./matrix-results
pnpm --dir apps/qa exec node --import tsx examples/local-web/verify-cases/measure.mjs ./two-cases delayed-text response-and-text
```

Set `WORKSHOP_KNOWN_BROKEN=0` to run the verifier with omissions and assertion sensitivity alone. Both modes still run each spec directly on both sites. The output directory contains `matrix.json`, a verification report and a direct replay result for each case. CI runs the full known-broken matrix. An improved classification is allowed. A newly accepted bad case, newly rejected good case or healthy replay failure fails CI.

## Results

The previous verifier accepted 28 of the 40 weak specs and rejected 10 of the 21 valid specs in this workshop. The review reported 11 false rejections. The network-response-and-text case passed on our original rerun. The revised verifier accepts one weak spec and rejects two valid specs, both with and without the known-broken URL.

- `mode-dependent-check` observes the process environment and inspects different text during verification. In direct replay it passes against the faulty site. Use trusted specs and configurations.
- `response-and-text` detects the faulty save in direct replay. After suppressing the click, the test times out waiting for the response before it can reach the UI assertion.
- `cast-subject` also detects the faulty site. Suppressing navigation leaves the preceding text read waiting on an empty page. Its TypeScript assertion is instrumented successfully, but the omission cannot be attributed to that assertion.

Every healthy direct replay was green. The last column gives the direct faulty replay status for **each test** in declaration order, so a failing sibling cannot conceal a green or skipped test. The three verifier columns give the whole-spec verdict.

### Weak specs

| Case | Previous | Omissions | With known-broken URL | Faulty direct replay |
| --- | --- | --- | --- | --- |
| `absent-typo` | pass | reject | reject | passed |
| `aliased-mocked-fixture` | pass | reject | reject | passed |
| `all-settled` | reject | reject | reject | passed |
| `any-text` | pass | reject | reject | passed |
| `any-url` | reject | reject | reject | passed |
| `assert-if-visible` | pass | reject | reject | passed |
| `body-visible` | pass | reject | reject | passed |
| `bound-route` | pass | reject | reject | passed |
| `catch-return-environment` | reject | reject | reject | passed |
| `catch-return-on-error` | pass | reject | reject | passed |
| `computed-route` | pass | reject | reject | passed |
| `computed-skip` | pass | reject | reject | skipped |
| `conditional-skip` | reject | reject | reject | skipped |
| `constant` | pass | reject | reject | passed |
| `constant-soft` | pass | reject | reject | passed |
| `destructured-skip` | pass | reject | reject | skipped |
| `early-return` | pass | reject | reject | passed |
| `edit-dom` | pass | reject | reject | passed |
| `empty-catch` | reject | reject | reject | passed |
| `empty-loop` | pass | reject | reject | passed |
| `empty-substring` | reject | reject | reject | passed |
| `equal-to-self` | pass | reject | reject | passed |
| `finally-return` | reject | reject | reject | passed |
| `fixture-fetch` | pass | reject | reject | passed |
| `fulfilled-route` | reject | reject | reject | passed |
| `heading-and-conditional` | pass | reject | reject | passed |
| `helper-type-only` | pass | reject | reject | passed |
| `inline-page` | pass | reject | reject | passed |
| `mode-dependent-check` | pass | pass | pass | passed |
| `nonnegative-count` | pass | reject | reject | passed |
| `relative-mocked-fixture` | reject | reject | reject | passed |
| `second-iteration-suppressed` | pass | reject | reject | passed |
| `shared-helper-swallowed` | pass | reject | reject | failed / passed |
| `skip-alias` | reject | reject | reject | failed / skipped |
| `test-info-skip` | pass | reject | reject | skipped |
| `test-without-expect` | reject | reject | reject | failed / passed |
| `then-rejection-handler` | pass | reject | reject | passed |
| `title-only` | pass | reject | reject | passed |
| `unawaited` | reject | reject | reject | failed |
| `weak-second-test` | pass | reject | reject | failed / passed |

### Valid specs

| Case | Previous | Omissions | With known-broken URL | Faulty direct replay |
| --- | --- | --- | --- | --- |
| `abort-analytics` | pass | pass | pass | failed |
| `aliased-page-object` | reject | pass | pass | failed |
| `aria-snapshot` | pass | pass | pass | failed |
| `cast-subject` | reject | reject | reject | failed |
| `configured-expect` | reject | pass | pass | failed |
| `delayed-element` | reject | pass | pass | failed |
| `delayed-text` | reject | pass | pass | failed |
| `fixed-loop` | pass | pass | pass | failed |
| `hook-with-expect` | pass | pass | pass | failed |
| `independent-soft` | pass | pass | pass | failed |
| `link-destination` | pass | pass | pass | failed |
| `local-helper` | pass | pass | pass | failed |
| `locator-fixture` | pass | pass | pass | failed |
| `non-null-subject` | reject | pass | pass | failed |
| `not-empty-then-text` | reject | pass | pass | failed |
| `related-soft` | reject | pass | pass | failed |
| `relative-page-object` | pass | pass | pass | failed |
| `response-and-text` | pass | reject | reject | failed |
| `success-no-error` | reject | pass | pass | failed |
| `to-pass` | reject | pass | pass | failed |
| `two-tests` | pass | pass | pass | failed / failed |
