CREATE TABLE "qa"."result_notifications" (
	"project_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"channel" text NOT NULL,
	"context" jsonb NOT NULL,
	"completed_at" timestamp with time zone,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_notifications_project_id_batch_id_channel_pk" PRIMARY KEY("project_id","batch_id","channel"),
	CONSTRAINT "result_notification_channel" CHECK ("qa"."result_notifications"."channel" IN ('commit','pr','discord'))
);
--> statement-breakpoint
ALTER TABLE "qa"."result_notifications" ADD CONSTRAINT "result_notifications_project_id_batch_id_batches_project_id_id_fk" FOREIGN KEY ("project_id","batch_id") REFERENCES "qa"."batches"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "result_notifications_pending" ON "qa"."result_notifications" USING btree ("available_at") WHERE "qa"."result_notifications"."completed_at" IS NULL;