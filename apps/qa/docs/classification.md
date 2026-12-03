# Failure classification

Open QA resolves each failure taxonomy by project and version. Set `OPEN_QA_CLASSIFICATION_REGISTRY` to the absolute path to deployment-owned JSON. Give the CLI, API and worker the same file, and give report and Studio deployments access to it for historical status labels. With the variable unset, each project uses the `neutral-v1` preset with `product-bug`, `test-case`, `env`, `flaky` and `agent`. With a registry configured, each project served by a writer needs its own entry. The CLI uses the local `projectId` in `.qa/config.yaml`, or the explicit project or `QA_PROJECT_ID` when that setting is absent. Its default local project ID is `local`. The API uses the authorized URL project and the worker uses the claimed job's project.

```json
{
  "projects": {
    "parcel": {
      "activeVersion": "shipping-v2",
      "versions": [
        {
          "version": "shipping-v2",
          "categories": [
            {
              "id": "routing-drift",
              "description": "The parcel was sent to a different destination than requested.",
              "origin": "product",
              "evaluation": { "minSamples": 6, "minPrecision": 0.8 },
              "notification": { "owner": "area", "channels": ["dashboard"] }
            },
            {
              "id": "allocation-unavailable",
              "description": "A required test resource or dependency could not be allocated.",
              "origin": "infra"
            }
          ],
          "rules": { "infrastructure": "allocation-unavailable" },
          "minEvaluationSamples": 6
        }
      ]
    }
  }
}
```

Versions and category IDs are lowercase slugs beginning with a letter, up to 70 characters. Use stable IDs and retain previous definitions when publishing a new active version. To retire a category, carry its ID into the new version with `"retired": true`, keeping its earlier definitions for readers. Switch the active version together across the writers and drain jobs on the old config first. Existing records stay attached to the version they were written with. The same category ID in two projects or versions is scoped by its full identity. Invalid or duplicate definitions, rules pointing to missing or retired categories, and an active version with no active categories are configuration errors.

New releases will continue to read valid documents in this registry JSON format. Compatible extensions add only optional fields and preserve the behavior of documents that omit them. Parsers reject unrecognized keys, so upgrade all consumers before using new fields. Taxonomy versions identify a project's category definitions independently of the JSON format.

Library consumers can construct a registry from the same JSON with `createClassificationRegistry(document)` from `@open-qa/qa-engine` (`@corvo/qa-engine` in this workspace). `registry.forProject("parcel")` returns the scope that `classifyFailure`, `classificationMetrics` and storage adapters use. `scope.current` exposes the active definition, `scope.resolve(version)` looks up a historical definition, and `scope.requireCategory(category, identity)` validates an active value. With no document, `createClassificationRegistry()` uses the neutral preset. `neutralClassificationPreset` can seed a consumer-owned definition, and `loadClassificationRegistry()` reads the deployment configuration. Obtain a fresh registry and recreate adapters bound to the previous scope when applying a deployment configuration update.

The default scope follows the deployment registry so directly assembled adapters and tools enforce the same categories as configured writers. The PostgreSQL store uses its project ID and remains readable if that project has no entry. The file store, model classifier, classification function and metrics use `local` without an explicit scope. Provide a scope for any other project. When the deployment registry is set, these defaults need an entry for the selected project to classify, write or evaluate.

## Writing and reviewing

- Model response schema and prompt use the active categories and descriptions. A valid automatic decision records its project and version, `origin` (`product`, `harness`, `judge`, `infra` or `unknown`), `cause`, `flakiness` and `needsReview`. The category can be `null` when evidence or confidence is insufficient. Model output that passed response validation is retained with its version, including low-confidence output submitted for review.
- The optional `infrastructure`, `reviewer` and `retry` rules select active categories. An unmapped rule records a null category that needs review. A successful automatic retry against the same verified target revision records `flakiness: "observed"`. The cause can remain `unknown`. This evidence can drive quarantine independently of the category name.
- For a local failed or error run, use `open-qa classify RUN routing-drift --taxonomy-version shipping-v2 --reason "Confirmed wrong destination"`. Add `--remote` to use the [classification API](server-api.md#failure-classification-and-human-labels). If the version is supplied, it must match the project's active version. A correction appends an audit entry with the authenticated human, reason, time, and original prediction. Later automatic writes preserve the human decision.
- `open-qa classification-import LABELS.json` is a local bulk correction command. The document includes `taxonomy` with `project` and `version`, and `labels` containing `runId`, `category` and `reason` for each row. Rows may include `origin`, `cause` or `flakiness`. The CLI validates the entire document, membership, and run eligibility before it starts writing. Each run is updated under its own lock. If an I/O error interrupts the import, inspect the audit before re-running the remaining entries.
- `open-qa classification-eval LABELS.json` uses an independent corpus with the same taxonomy identity and rows containing `runId` and expected `category`. It evaluates the original prediction when a human correction exists, and applies the active registry's coverage and precision settings. Output includes the taxonomy, missing predictions and metrics per active category. Legacy arrays of corpus rows still use the selected project's active taxonomy.
- Notifications use each active category's optional routing. The owner enum selects the run's `area` owner, its `flow` owner or the configured `infra` owner. These are the three recipient sources available to the notifier. Channel IDs follow the same slug rules as category IDs so consumers can route to their own destinations through the injected transport. The neutral preset uses channels such as `discord-qa` and `dashboard`. `minFlakyStreak` gates a route when present.

The normal writers are the CLI engine and file store, the CLI/API human correction path, the local label importer, and the worker's fenced PostgreSQL store, including verified retry completion. The file and PostgreSQL stores both validate effective classifications before writing. The repeat summary is a projection of saved classifications and retry evidence.

## Reading and migrating existing categories

Use `open-qa classification-show RUN` to export the effective value and audit history in JSON. The command supports local runs and `--remote`. The API GET returns the recorded decision and labels. The CLI, standalone HTML report, and Studio show the recorded category and version, with status for unknown, retired, unversioned, or review-needed data. Missing registry entries leave the recorded category visible. Use `FileRunReader` from `@open-qa/qa-inspect/server` (`@corvo/qa-inspect/server` in this workspace) to access this history for a stored file run. API consumers can use `readClassificationHistory(classification, labels, projectId)` from the same package to interpret a payload against their registry.

Keep legacy values as recorded until the consumer decides how to handle them. To accept one for new writes, explicitly register its ID and description in your project taxonomy. To move to a different category, export the source records, document the mapping and apply audited corrections. Keep original predictions and audit records. Setup and conversion for Corvo belong in the Corvo deployment.

## PostgreSQL upgrade and rollback

Apply `0018_classification_registry` after `0017_provider_notifications` before deploying the new API and worker. Stop the previous writers and back up PostgreSQL and local run directories before the upgrade. `0018` preserves existing run metadata, categories and labels. It adds nullable label details for new taxonomy identity and review axes. PostgreSQL checks representation and the identity's consistency with the owning row. Project/version/category membership is checked in the application, and `0018` adds no foreign keys.

Before applying the migration, check for legacy JSON values stored in a shape that `0018` rejects.

```sql
SELECT count(*) FROM qa.runs
WHERE metadata ? 'failureClassification'
  AND jsonb_typeof(metadata->'failureClassification') NOT IN ('object', 'null');

SELECT count(*) FROM qa.classification_labels
WHERE jsonb_typeof(predicted) NOT IN ('object', 'null');
```

If either count is nonzero, inspect the affected rows with the deployment owner and preserve the original data before correcting the JSON and applying the migration. A constraint violation aborts the migration transaction. When reading labels after the upgrade, the API ignores unrecognized keys in `classification_labels.details` and omits optional details that fail validation as a group. The required audit fields remain readable.

There is no down migration. Earlier binaries expect the five neutral categories and may reject new IDs, null decisions or extended JSON. Switching the active taxonomy back only changes future writes. For a database rollback, stop writers and restore the pre-upgrade backup into a separate database with matching binaries and configuration. That backup omits writes made since it was taken. If those writes must carry forward, export them first and plan a consumer-owned conversion covering run metadata, label categories and predictions, and repeat summaries. Keep a copy of the original records and verify the converted data before switching over.
