# Flow authoring notes

The author wrote program and YAML flows from the same [requirements](requirements.md) and used only the original apps while authoring. [Authoring records](authoring.json) describe trial attempts, changes, known gaps, and the original-page tamper checks. Two program trials were interrupted externally and retained in the ledger. Their status does not describe a failed requirement.

## Program flows

Natural-language actions let the model work with unnamed controls and rich text. Program flows used snapshots to read values and compare state across steps. This supported deterministic checks for list changes and arithmetic. Each flow repeated the snapshot helpers because the program loader permitted only the flow definition import. Requirement markers such as `[s3]` let the runner map generated step IDs back to the specification. The author represented custom step failures through a typed URL check that carried the intended failure message.

The author checked the main heading in place of the document title. The runner had no CSS-class or style assertion for active navigation. A 16,000-character snapshot cap limited line-item checks near the end of the quote page. The sum of all line totals was still checked.

## YAML flows

The author wrote a second set because replay required declarative action steps with typed postconditions. The short declarations could check visible text, roles, and URLs. They could not express several required absence, counting, or cross-step comparisons. Visibility also depended on the viewport. The author recorded those gaps in [coverage.json](yaml/coverage.json) before scoring.

Replay could fall back to the model when controls were ambiguous or actions failed. A fallback could leave a pending or unavailable cache entry. Restoring the original recording before each scored run kept previous fallbacks from affecting later attempts.

The delivery includes the original frozen bytes and the [delivery SHA-256 manifest](runner/flow-sha256.txt). The fixed test runtime supplied the tool-schema change needed by the trial gateway.
