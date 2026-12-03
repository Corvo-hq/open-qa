ALTER TABLE "qa"."result_notifications" DROP CONSTRAINT "result_notification_channel";--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD COLUMN "provider" text;--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD CONSTRAINT "result_notification_route" CHECK (("qa"."result_notifications"."kind" IS NULL AND "qa"."result_notifications"."provider" IS NULL) OR (
        "qa"."result_notifications"."kind" IS NOT NULL AND "qa"."result_notifications"."provider" IS NOT NULL
        AND "qa"."result_notifications"."kind" ~ '^[a-z][a-z0-9.-]{0,63}$'
        AND "qa"."result_notifications"."provider" ~ '^[a-z][a-z0-9-]{0,63}$'
      ));--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD CONSTRAINT "result_notification_channel" CHECK ("qa"."result_notifications"."channel" ~ '^[a-z][a-z0-9-]{0,69}$');
--> statement-breakpoint
UPDATE "qa"."result_notifications"
SET "kind" = 'batch.completed', "provider" = "channel"
WHERE "channel" IN ('commit', 'pr', 'discord');
