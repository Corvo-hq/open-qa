ALTER TABLE "qa"."classification_labels" DROP CONSTRAINT "classification_label_category";--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" DROP CONSTRAINT "classification_prediction_category";--> statement-breakpoint
ALTER TABLE "qa"."runs" DROP CONSTRAINT "run_classification";--> statement-breakpoint
ALTER TABLE "qa"."runs" DROP CONSTRAINT "run_classification_metadata";--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" ADD COLUMN "details" jsonb;--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" ADD CONSTRAINT "classification_label_details" CHECK (jsonb_typeof("qa"."classification_labels"."details") = 'object'
        AND (NOT ("qa"."classification_labels"."details" ? 'taxonomy') OR (
    jsonb_typeof("qa"."classification_labels"."details"->'taxonomy') = 'object'
    AND jsonb_typeof("qa"."classification_labels"."details"->'taxonomy'->'project') = 'string'
    AND "qa"."classification_labels"."details"->'taxonomy'->>'project' = "qa"."classification_labels"."project_id"
    AND jsonb_typeof("qa"."classification_labels"."details"->'taxonomy'->'version') = 'string'
    AND length("qa"."classification_labels"."details"->'taxonomy'->>'version') BETWEEN 1 AND 70
  ) IS TRUE));--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" ADD CONSTRAINT "classification_label_category" CHECK (length("qa"."classification_labels"."category") BETWEEN 1 AND 70);--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" ADD CONSTRAINT "classification_prediction_category" CHECK (jsonb_typeof("qa"."classification_labels"."predicted") = 'null' OR (jsonb_typeof("qa"."classification_labels"."predicted") = 'object'
        AND (NOT ("qa"."classification_labels"."predicted" ? 'category') OR jsonb_typeof("qa"."classification_labels"."predicted"->'category') IN ('null', 'string'))
        AND (NOT ("qa"."classification_labels"."predicted" ? 'taxonomy') OR (
    jsonb_typeof("qa"."classification_labels"."predicted"->'taxonomy') = 'object'
    AND jsonb_typeof("qa"."classification_labels"."predicted"->'taxonomy'->'project') = 'string'
    AND "qa"."classification_labels"."predicted"->'taxonomy'->>'project' = "qa"."classification_labels"."project_id"
    AND jsonb_typeof("qa"."classification_labels"."predicted"->'taxonomy'->'version') = 'string'
    AND length("qa"."classification_labels"."predicted"->'taxonomy'->>'version') BETWEEN 1 AND 70
  ) IS TRUE)));--> statement-breakpoint
ALTER TABLE "qa"."runs" ADD CONSTRAINT "run_classification" CHECK (length("qa"."runs"."classification") BETWEEN 1 AND 70);--> statement-breakpoint
ALTER TABLE "qa"."runs" ADD CONSTRAINT "run_classification_metadata" CHECK (NOT ("qa"."runs"."metadata" ? 'failureClassification')
        OR jsonb_typeof("qa"."runs"."metadata"->'failureClassification') = 'null'
        OR (jsonb_typeof("qa"."runs"."metadata"->'failureClassification') = 'object'
          AND (NOT (("qa"."runs"."metadata"->'failureClassification') ? 'category') OR jsonb_typeof(("qa"."runs"."metadata"->'failureClassification')->'category') IN ('null', 'string'))
          AND (NOT ("qa"."runs"."metadata"->'failureClassification' ? 'taxonomy') OR (
            (NOT (("qa"."runs"."metadata"->'failureClassification') ? 'taxonomy') OR (
    jsonb_typeof(("qa"."runs"."metadata"->'failureClassification')->'taxonomy') = 'object'
    AND jsonb_typeof(("qa"."runs"."metadata"->'failureClassification')->'taxonomy'->'project') = 'string'
    AND ("qa"."runs"."metadata"->'failureClassification')->'taxonomy'->>'project' = "qa"."runs"."project_id"
    AND jsonb_typeof(("qa"."runs"."metadata"->'failureClassification')->'taxonomy'->'version') = 'string'
    AND length(("qa"."runs"."metadata"->'failureClassification')->'taxonomy'->>'version') BETWEEN 1 AND 70
  ) IS TRUE)
            AND ("qa"."runs"."metadata"->'failureClassification' ? 'category')
            AND "qa"."runs"."metadata"->'failureClassification'->>'category' IS NOT DISTINCT FROM "qa"."runs"."classification"
          ))));