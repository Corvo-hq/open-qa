ALTER TABLE "qa"."server_submissions" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "qa"."server_submissions" SET "created_at" = ("response"->>'createdAt')::timestamptz;--> statement-breakpoint
CREATE INDEX "submission_created" ON "qa"."server_submissions" USING btree ("project_id","created_at" DESC NULLS LAST,"batch_id");