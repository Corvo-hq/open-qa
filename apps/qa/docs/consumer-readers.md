# Consumer publication check and flow readers

Available in the `0.1.0-alpha.3` release train. These are Node-only ESM APIs with
TypeScript declarations. Install all seven same-version packages on the supported
Linux x64 glibc / Node 22 platform; no cloud configuration is selected implicitly.

## Gate an artifact upload

```ts
import { assertPublishableRuns } from "@open-qa/qa/publication-check";

// Collect actual secret values in memory from the consumer's credential providers.
const secrets: Iterable<string> = runtimeSecrets;
await assertPublishableRuns(qaRoot, secrets);
// Upload only after this resolves; keep the checked directory unchanged.
```

`assertPublishableRuns(root: string, secrets: Iterable<string>): Promise<void>`
checks every run under `<root>/runs`. It requires a valid passing artifact scan
receipt, rescans current artifacts using the caller's additional secret values,
and compares both file digests and the stored findings digest with the receipt. A missing/failed receipt, changed,
added or deleted artifact, newly recognized secret, or unreadable run rejects.
It checks encoded/split secrets using the same scanner as run completion.
A missing or mismatched findings digest prompts you to rerun the affected flow. Other failures throw
`Artifact publication check failed; upload blocked`. Errors omit
raw paths, file contents, parser details and nested causes. The function does not
log or write files. Do not print the supplied secrets in caller diagnostics.

The caller must supply every secret that could appear in artifacts, including
credentials resolved after the run's receipt was recorded. This checks known
values; it cannot discover arbitrary unknown credentials. Do not edit receipts
to bypass a failure. Keep the run directory private and stable between this
check and upload; concurrent changes after the check are outside this API's
snapshot guarantee. Consumer-specific inventory discovery, notifications and
upload selection remain the consumer's responsibility.

A library subpath keeps secret values in memory and composes directly with an
existing CI upload gate, without passing them in shell arguments or adding a
second CLI configuration format.

## Read resolved flow definitions

```ts
import {
  loadFlow,
  loadFlows,
  loadFlowDocument,
  loadFlowDocuments,
  type LoadedFlow,
} from "@open-qa/qa/flows";

const flows = await loadFlows(qaRoot, `${qaRoot}/suites/smoke`);
const document: LoadedFlow = await loadFlowDocument(flowFile, qaRoot);
```

- `loadFlow(file, qaRoot?)` returns one resolved `FlowSpec`.
- `loadFlows(qaRoot, directory = qaRoot)` returns resolved specs in a subtree.
- `loadFlowDocument(file, qaRoot?)` returns the spec, definition revisions and a
  source-position diagnostic function.
- `loadFlowDocuments(qaRoot, directory = qaRoot, onError?)` returns those documents;
  errors throw unless the caller supplies `onError`. Duplicate flow keys always
  throw. Without `qaRoot`, single-file readers search for an ancestor `.qa`.

Readers use the CLI's YAML/TypeScript static parsers, config and nearest-suite
defaults, root containment, symlink rejection and root-wide duplicate-key rules.
Reading a TypeScript program creates its sandbox runner but does not execute the
program or connect to a target. Invoking its returned `run` function is execution.
Reader errors retain source positions and can include user-authored values;
keep that output private. The publication check uses its separate safe error
boundary described above.

Consumers need the resolved setup/teardown/defaults for offline contract tests;
CLI validation alone does not return those specs. This small named reader entry
avoids copying parser/default semantics or importing implementation file URLs.
