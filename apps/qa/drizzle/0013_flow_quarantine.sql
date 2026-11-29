CREATE TABLE "qa"."flow_results" (
	"project_id" text NOT NULL,
	"execution_id" text NOT NULL,
	"flow" text NOT NULL,
	"quarantined" integer NOT NULL,
	CONSTRAINT "flow_results_project_id_execution_id_pk" PRIMARY KEY("project_id","execution_id"),
	CONSTRAINT "flow_result_quarantined" CHECK ("qa"."flow_results"."quarantined" IN (0,1))
);
--> statement-breakpoint
CREATE TABLE "qa"."flow_statuses" (
	"project_id" text NOT NULL,
	"flow" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"flaky_streak" integer DEFAULT 0 NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"owner" text,
	"latest_repeat" jsonb,
	CONSTRAINT "flow_statuses_project_id_flow_pk" PRIMARY KEY("project_id","flow"),
	CONSTRAINT "flow_status" CHECK ("qa"."flow_statuses"."status" IN ('active','quarantined')),
	CONSTRAINT "flow_streak" CHECK ("qa"."flow_statuses"."flaky_streak" >= 0 AND "qa"."flow_statuses"."generation" >= 0)
);
--> statement-breakpoint
CREATE TABLE "qa"."quarantine_notifications" (
	"project_id" text NOT NULL,
	"flow" text NOT NULL,
	"generation" integer NOT NULL,
	"run_id" text NOT NULL,
	"owner" text,
	"completed_at" timestamp with time zone,
	"abandoned_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quarantine_notifications_project_id_flow_generation_pk" PRIMARY KEY("project_id","flow","generation"),
	CONSTRAINT "quarantine_notification_attempts" CHECK ("qa"."quarantine_notifications"."attempts" BETWEEN 0 AND 5)
);
