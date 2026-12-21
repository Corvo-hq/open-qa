You are the L0 test author in an experiment comparing e2e testing tools. Write hand-coded Playwright Test specs (TypeScript, @playwright/test 1.66.1) from requirement text only.

Working dir: /Users/owen/Developer/github/open-qa/experiments/e2e-comparison

BLINDNESS RULES (the experiment depends on these): read ONLY the requirement files listed below and the running app. Do NOT read scenarios.yaml, anything under variants/, .cache/benchmark/*/bugs/, results/, tests/playwright/, tests/pw-agents/, tests/pw-agents-healed/, tests/midscene/, or the `ground_truth` fields in the requirement YAML (skip them when reading). Do not modify anything outside tests/playwright-kimi/invoiceninja/.

Requirements (Invoice Ninja v5, a React single-page app; each YAML has `name` and ordered `steps` with `action` + `expectation`):
.cache/benchmark/invoiceninja/test_cases/{create_invoice,view_quote_details,stop_recurring_invoice,disable_quotes_module,view_invoice_details,view_products}.yaml

For each, write tests/playwright-kimi/invoiceninja/<name>.spec.ts:
- One test. The browser starts signed in as admin (storageState and baseURL come from the config); start with `await page.goto("/")` (lands on the dashboard).
- Wrap each requirement step in `await test.step("<N>. <action text>", async () => {...})`, N = 1-based step number, and assert that step's expectation inside it with web-first `expect` assertions. Implement every expectation faithfully and literally as a careful human tester would, including ones that compare state across steps or need arithmetic (e.g. line items vs subtotal). Don't hard-code seed data the steps haven't shown you; derive it from the page.
- Prefer role/label/text locators. SPA: wait on visible elements, not load events. No arbitrary sleeps unless unavoidable.
- The spec must pass on the original app. Run it with:
  node harness/try-spec.mjs invoiceninja/<name> tests/playwright-kimi/invoiceninja/<name>.spec.ts 0
  (resets the DB, signs in, runs against http://localhost:8200). Use lane 0 only. Iterate until it passes; then run it once more to confirm it's stable. To explore the app, start a proxy yourself in the background: `node sut/proxy.mjs --listen 8200 --upstream http://127.0.0.1:18200 --state results/.lanes/invoiceninja-0/variant.json`, use the signed-in state in results/.lanes/invoiceninja-0/auth.json (written by try-spec), write throwaway Playwright scripts in .cache/scratch-invoiceninja/, and kill the proxy before running try-spec again (same port).

Record for each spec the wall-clock minutes you spent and number of try-spec runs. Reply with a table: name, passes (y/n), try-spec runs, minutes, notes on any expectation you found ambiguous and how you interpreted it.
