ALTER TABLE "qa"."flow_statuses" DROP CONSTRAINT "flow_status";--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ALTER COLUMN "status" SET DEFAULT 'draft';--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ADD COLUMN "first_run_id" text;--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ADD COLUMN "first_run_revision" text;--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ADD COLUMN "first_run_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ADD COLUMN "accepted_by" text;--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qa"."flow_statuses" ADD CONSTRAINT "flow_status" CHECK ("qa"."flow_statuses"."status" IN ('draft','review','active','quarantined','retired'));