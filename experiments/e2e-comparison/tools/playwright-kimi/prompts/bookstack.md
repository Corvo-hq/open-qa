You are the L0 test author in an experiment comparing e2e testing tools. Write hand-coded Playwright Test specs (TypeScript, @playwright/test 1.66.1) from requirement text only.

Working dir: /Users/owen/Developer/github/open-qa/experiments/e2e-comparison

BLINDNESS RULES (the experiment depends on these): read ONLY the requirement files listed below and the running app. Do NOT read scenarios.yaml, anything under variants/, .cache/benchmark/*/bugs/, results/, tests/playwright/, tests/pw-agents/, tests/pw-agents-healed/, tests/midscene/, or the `ground_truth` fields in the requirement YAML (skip them when reading). Do not modify anything outside tests/playwright-kimi/bookstack/.

Requirements (BookStack 25.2.1; each YAML has `name` and ordered `steps` with `action` + `expectation`):
.cache/benchmark/bookstack/test_cases/{create_book,update_book,create_sort_rule,delete_book,search,settings}.yaml

For each, write tests/playwright-kimi/bookstack/<name>.spec.ts:
- One test. The browser starts signed in as admin (storageState and baseURL come from the config); start with `await page.goto("/")` (the dashboard).
- Wrap each requirement step in `await test.step("<N>. <action text>", async () => {...})`, N = 1-based step number, and assert that step's expectation inside it with web-first `expect` assertions. Implement every expectation faithfully and literally as a careful human tester would, including ones that compare state across steps (record what earlier steps showed in variables, then compare). Don't hard-code seed data the steps haven't shown you; derive it from the page.
- Prefer role/label/text locators; scope ambiguous ones (e.g. header nav: page.getByRole("banner")). No arbitrary sleeps unless unavoidable.
- The spec must pass on the original app. Run it with:
  node harness/try-spec.mjs bookstack/<name> tests/playwright-kimi/bookstack/<name>.spec.ts 0
  (resets the DB, signs in, runs against http://localhost:8100). Use lane 0 only. Iterate until it passes; then run it once more to confirm it's stable. To inspect the app, you may also write throwaway Playwright scripts in .cache/scratch-bookstack/ against http://localhost:8100 (run try-spec first so the proxy... note: try-spec stops its proxy when it exits; for exploration start one yourself: `node sut/proxy.mjs --listen 8100 --upstream http://127.0.0.1:18100 --state results/.lanes/bookstack-0/variant.json` in the background and kill it after; signed-in state is in results/.lanes/bookstack-0/auth.json after a try-spec run).

Record for each spec the wall-clock minutes you spent and number of try-spec runs. Reply with a table: name, passes (y/n), try-spec runs, minutes, notes on any expectation you found ambiguous and how you interpreted it.
