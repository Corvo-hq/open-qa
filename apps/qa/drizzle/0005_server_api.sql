CREATE TABLE "qa"."read_publications" (
	"project_id" text NOT NULL,
	"kind" text NOT NULL,
	"document" jsonb NOT NULL,
	CONSTRAINT "read_publications_project_id_kind_pk" PRIMARY KEY("project_id","kind")
);
--> statement-breakpoint
CREATE TABLE "qa"."server_submissions" (
	"project_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"batch_id" text NOT NULL,
	"response" jsonb NOT NULL,
	CONSTRAINT "server_submissions_project_id_principal_id_idempotency_key_pk" PRIMARY KEY("project_id","principal_id","idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "qa"."server_submissions" ADD CONSTRAINT "server_submissions_project_id_batch_id_batches_project_id_id_fk" FOREIGN KEY ("project_id","batch_id") REFERENCES "qa"."batches"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "submission_batch" ON "qa"."server_submissions" USING btree ("project_id","batch_id");