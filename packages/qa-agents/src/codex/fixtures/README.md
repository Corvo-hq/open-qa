# Synthetic CLI protocol fixture

`recorded-session.jsonl` is authored protocol data, not a CLI capture. Its fixed
thread ID, MCP call/result and zero usage values are invented. The filename stays
stable for the fake CLI contract reader. Rebuild/check it from the repository root:

```bash
node apps/qa/scripts/synthetic-fixtures.mjs
node apps/qa/scripts/synthetic-fixtures.mjs --check
```

`runtime.test.ts` replays it through the real SDK and fake executable. The separate
`tool-surface.test.ts` runs the pinned native CLI against a loopback scripted
Responses backend with fake credentials. It checks the actual advertised tool
surface and isolation but never overwrites this public fixture. No model account
or network service is needed. Real subscription smoke remains opt-in; its output
is private and must not be copied into these fixtures.
