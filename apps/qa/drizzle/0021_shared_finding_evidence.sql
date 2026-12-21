ALTER TABLE "qa"."findings" DROP CONSTRAINT "finding_category";--> statement-breakpoint
ALTER TABLE "qa"."findings" ALTER COLUMN "actor" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "qa"."findings" ALTER COLUMN "step" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "qa"."findings" ADD COLUMN "details" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "qa"."findings" ADD CONSTRAINT "finding_category" CHECK ("qa"."findings"."category" IN ('scope','functional','usability','accessibility','performance','content','other'));