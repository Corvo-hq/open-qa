# Architecture and ports

| Workspace             | Responsibility / public boundary                                                  |
| --------------------- | --------------------------------------------------------------------------------- |
| `packages/qa-engine`  | Flow schemas, conductor, agent/stage/storage/credential ports; fake testing ports |
| `packages/qa-agents`  | Claude Code, Codex and Pi agent adapters; model credentials stay with the runtime |
| `packages/qa-stage`   | HTTP stage, browser/chat surfaces, recorder and deployment bundle                 |
| `packages/qa-replay`  | Browser timeline, isolated replay surface and resources                           |
| `packages/qa-inspect` | Browser-safe projections; filesystem readers only under `/server`                 |
| `apps/qa`             | CLI, file adapters, reports, hooks; optional PostgreSQL/API/worker adapters       |
| `apps/qa-studio`      | Read-only local Next server with its own UI kit and standalone runtime            |

The CLI talks to stage over HTTP; it resolves stage and Studio executable entries
as subprocesses. The engine takes ports; consumers register their own business
hooks. Product account setup, suites, CI and deployment stay with the consumer.
Local operation defaults to file storage. PostgreSQL, cloud storage, E2B and paid
models require explicit consumer configuration.

The copied Gmail adapter and status vocabulary are maintained in the framework;
no email/status workspace is exported. `packages/ui` is excluded: Studio owns its
copied kit. Three private build-only workspaces provide TypeScript, ESLint and UI
lint rules; they are not published or installed by consumers.

See [distribution exports](apps/qa/docs/distributions.md#package-and-export-boundaries)
for JS/types/runtime assets, [HTTP API](apps/qa/docs/server-api.md) for endpoint
contracts and [flow schema](apps/qa/docs/flow-schema.md) for YAML/TypeScript input.
The engine's `src/ports/` and protocol exports are the authoritative port types.
