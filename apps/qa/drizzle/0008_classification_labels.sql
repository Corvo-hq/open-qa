CREATE TABLE "qa"."classification_labels" (
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"category" text NOT NULL,
	"reason" text NOT NULL,
	"modified_by" text NOT NULL,
	"modified_at" double precision NOT NULL,
	"predicted" jsonb,
	CONSTRAINT "classification_labels_project_id_run_id_ordinal_pk" PRIMARY KEY("project_id","run_id","ordinal"),
	CONSTRAINT "classification_label_category" CHECK ("qa"."classification_labels"."category" IN ('corvo-bug','test-case','env','flaky','agent'))
);
--> statement-breakpoint
ALTER TABLE "qa"."classification_labels" ADD CONSTRAINT "classification_labels_project_id_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","run_id") REFERENCES "qa"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;