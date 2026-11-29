# CLI development

Run `pnpm qa --version`, `pnpm --silent qa --version`, then validate:

```sh
pnpm --silent qa validate apps/qa/fixtures/flows/changelog.flow.yaml --root apps/qa/fixtures/flows
```

Use lint, check-types and test in this workspace. Keep stage access over HTTP,
use synthetic fixtures and never load real credentials in tests. The stage and
Studio launch through their exported executables. See docs/flow-schema.md.
