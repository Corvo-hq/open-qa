CREATE TABLE "qa"."findings" (
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"actor" text NOT NULL,
	"step" text NOT NULL,
	"category" text NOT NULL,
	"severity" text NOT NULL,
	"description" text NOT NULL,
	"event_seqs" jsonb NOT NULL,
	"shots" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "findings_project_id_run_id_ordinal_pk" PRIMARY KEY("project_id","run_id","ordinal"),
	CONSTRAINT "finding_ordinal_positive" CHECK ("qa"."findings"."ordinal" > 0),
	CONSTRAINT "finding_severity" CHECK ("qa"."findings"."severity" IN ('low','medium','high')),
	CONSTRAINT "finding_category" CHECK ("qa"."findings"."category" IN ('scope','other'))
);
--> statement-breakpoint
ALTER TABLE "qa"."findings" ADD CONSTRAINT "findings_project_id_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","run_id") REFERENCES "qa"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;