CREATE TABLE "qa"."worker_slots" (
	"id" integer PRIMARY KEY NOT NULL,
	"project_id" text,
	"job_id" text,
	CONSTRAINT "worker_slot_range" CHECK ("qa"."worker_slots"."id" BETWEEN 1 AND 8),
	CONSTRAINT "worker_slot_pair" CHECK (("qa"."worker_slots"."project_id" IS NULL) = ("qa"."worker_slots"."job_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD COLUMN "owner" text;--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD COLUMN "epoch" bigserial NOT NULL;--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD COLUMN "retry_of" text;--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD COLUMN "cleaned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD COLUMN "verified_revision" text;--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD COLUMN "infrastructure_failure" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "worker_slot_job" ON "qa"."worker_slots" USING btree ("project_id","job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_run" ON "qa"."jobs" USING btree ("project_id","run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_retry" ON "qa"."jobs" USING btree ("project_id","retry_of");--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD CONSTRAINT "job_attempt" CHECK ("qa"."jobs"."attempts" IN (0,1));--> statement-breakpoint
INSERT INTO qa.worker_slots(id) SELECT generate_series(1,8);
