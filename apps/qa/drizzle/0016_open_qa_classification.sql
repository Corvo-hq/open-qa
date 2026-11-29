ALTER TABLE "qa"."classification_labels" DROP CONSTRAINT "classification_label_category";
--> statement-breakpoint
UPDATE "qa"."classification_labels" SET "category" = 'product-bug' WHERE "category" = 'corvo-bug';
--> statement-breakpoint
UPDATE "qa"."classification_labels" SET "predicted" = jsonb_set("predicted", '{category}', '"product-bug"') WHERE "predicted"->>'category' = 'corvo-bug';
--> statement-breakpoint
UPDATE "qa"."runs" SET "classification" = 'product-bug' WHERE "classification" = 'corvo-bug';
--> statement-breakpoint
UPDATE "qa"."runs" SET "metadata" = jsonb_set("metadata", '{failureClassification,category}', '"product-bug"') WHERE "metadata"->'failureClassification'->>'category' = 'corvo-bug';
--> statement-breakpoint
UPDATE "qa"."flow_statuses" SET "latest_repeat" = jsonb_set("latest_repeat", '{runs}',
  (SELECT jsonb_agg(CASE WHEN item->>'category' = 'corvo-bug'
    THEN jsonb_set(item, '{category}', '"product-bug"') ELSE item END ORDER BY ordinal)
   FROM jsonb_array_elements("latest_repeat"->'runs') WITH ORDINALITY AS r(item, ordinal)))
WHERE EXISTS (
  SELECT 1 FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof("latest_repeat"->'runs') = 'array'
      THEN "latest_repeat"->'runs' ELSE '[]'::jsonb END
  ) AS r(item) WHERE item->>'category' = 'corvo-bug'
);
--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" ADD CONSTRAINT "classification_label_category" CHECK ("qa"."classification_labels"."category" IN ('product-bug','test-case','env','flaky','agent'));
--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" ADD CONSTRAINT "classification_prediction_category" CHECK ("qa"."classification_labels"."predicted"->>'category' IN ('product-bug','test-case','env','flaky','agent'));
--> statement-breakpoint
ALTER TABLE "qa"."runs" ADD CONSTRAINT "run_classification" CHECK ("qa"."runs"."classification" IN ('product-bug','test-case','env','flaky','agent'));
--> statement-breakpoint
ALTER TABLE "qa"."runs" ADD CONSTRAINT "run_classification_metadata" CHECK ("qa"."runs"."metadata"->'failureClassification'->>'category' IN ('product-bug','test-case','env','flaky','agent'));
