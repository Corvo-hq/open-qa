DROP INDEX "qa"."runs_recent";--> statement-breakpoint
ALTER TABLE "qa"."event_chunks" ADD COLUMN "cleaned_at" timestamp with time zone;--> statement-breakpoint
-- Give already-cleaned tombstones one bounded late-upload recovery window.
UPDATE "qa"."event_chunks" SET "cleaned_at" = clock_timestamp() WHERE "state" = 'cleaned';--> statement-breakpoint
CREATE INDEX "runs_recent" ON "qa"."runs" USING btree ("project_id","started_at" DESC NULLS LAST,"id" COLLATE "C");
