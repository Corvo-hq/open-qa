DROP INDEX "qa"."result_notifications_pending";--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD COLUMN "abandoned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "result_notifications_pending" ON "qa"."result_notifications" USING btree ("available_at") WHERE "qa"."result_notifications"."completed_at" IS NULL AND "qa"."result_notifications"."abandoned_at" IS NULL;--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD CONSTRAINT "result_notification_attempts" CHECK ("qa"."result_notifications"."attempts" BETWEEN 0 AND 5);