ALTER TABLE "qa"."runs" ADD COLUMN "usage" jsonb;--> statement-breakpoint
ALTER TABLE "qa"."runs" ADD COLUMN "error_reason" text;