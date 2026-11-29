CREATE SCHEMA "qa";
--> statement-breakpoint
CREATE TABLE "qa"."artifacts" (
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"path" text NOT NULL,
	"kind" text NOT NULL,
	"object_key" text NOT NULL,
	"bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "artifacts_project_id_run_id_path_pk" PRIMARY KEY("project_id","run_id","path")
);
--> statement-breakpoint
CREATE TABLE "qa"."batches" (
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"trigger" text NOT NULL,
	"target" text,
	"commit" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "batches_project_id_id_pk" PRIMARY KEY("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "qa"."credentials" (
	"project_id" text NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"secret_ref" text NOT NULL,
	CONSTRAINT "credentials_project_id_user_id_provider_pk" PRIMARY KEY("project_id","user_id","provider")
);
--> statement-breakpoint
CREATE TABLE "qa"."event_chunks" (
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"id" text NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"count" integer NOT NULL,
	"bytes" integer NOT NULL,
	"first_seq" bigint NOT NULL,
	"last_seq" bigint NOT NULL,
	"first_t" double precision NOT NULL,
	"last_t" double precision NOT NULL,
	"state" text DEFAULT 'uploading' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_chunks_project_id_run_id_id_pk" PRIMARY KEY("project_id","run_id","id"),
	CONSTRAINT "chunk_state" CHECK ("qa"."event_chunks"."state" IN ('uploading','committed','abandoned','cleaned')),
	CONSTRAINT "chunk_range" CHECK ("qa"."event_chunks"."count" > 0 AND "qa"."event_chunks"."bytes" > 0 AND "qa"."event_chunks"."first_seq" > 0 AND "qa"."event_chunks"."last_seq" >= "qa"."event_chunks"."first_seq" AND "qa"."event_chunks"."last_t" >= "qa"."event_chunks"."first_t")
);
--> statement-breakpoint
CREATE TABLE "qa"."events" (
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"t" double precision NOT NULL,
	"kind" text NOT NULL,
	"actor" text,
	"step" text,
	"chunk_id" text NOT NULL,
	"offset" integer NOT NULL,
	CONSTRAINT "events_project_id_run_id_seq_pk" PRIMARY KEY("project_id","run_id","seq")
);
--> statement-breakpoint
CREATE TABLE "qa"."jobs" (
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"run_id" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "jobs_project_id_id_pk" PRIMARY KEY("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "qa"."lanes" (
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"actor" text NOT NULL,
	"status" text NOT NULL,
	"started_at" double precision NOT NULL,
	"finished_at" double precision,
	CONSTRAINT "lanes_project_id_run_id_actor_pk" PRIMARY KEY("project_id","run_id","actor")
);
--> statement-breakpoint
CREATE TABLE "qa"."lease_claims" (
	"project_id" text NOT NULL,
	"identity" text NOT NULL,
	"lease_id" text NOT NULL,
	CONSTRAINT "lease_claims_project_id_identity_pk" PRIMARY KEY("project_id","identity")
);
--> statement-breakpoint
CREATE TABLE "qa"."lease_resources" (
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"kind" text NOT NULL,
	"canonical_id" text NOT NULL,
	"secret_ref" text NOT NULL,
	CONSTRAINT "lease_resources_project_id_id_pk" PRIMARY KEY("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "qa"."leases" (
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"run_id" text NOT NULL,
	"actor" text NOT NULL,
	"owner" text NOT NULL,
	"epoch" bigserial NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"allocations" jsonb NOT NULL,
	CONSTRAINT "leases_project_id_id_pk" PRIMARY KEY("project_id","id"),
	CONSTRAINT "lease_state" CHECK ("qa"."leases"."state" IN ('active','quarantined','released'))
);
--> statement-breakpoint
CREATE TABLE "qa"."runs" (
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"batch_id" text,
	"flow" text NOT NULL,
	"started_at" double precision NOT NULL,
	"metadata" jsonb,
	"phase" text DEFAULT 'queued' NOT NULL,
	"verdict" text,
	"finished_at" double precision,
	"reason" text,
	"event_count" integer DEFAULT 0 NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"last_t" double precision DEFAULT 0 NOT NULL,
	"event_bytes" bigint DEFAULT 0 NOT NULL,
	"writer_lease_id" text,
	CONSTRAINT "runs_project_id_id_pk" PRIMARY KEY("project_id","id"),
	CONSTRAINT "run_cursor_nonnegative" CHECK ("qa"."runs"."last_seq" >= 0 AND "qa"."runs"."last_t" >= 0 AND "qa"."runs"."event_count" >= 0 AND "qa"."runs"."event_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "qa"."step_runs" (
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"actor" text NOT NULL,
	"step" text NOT NULL,
	"seq" bigint NOT NULL,
	"status" text NOT NULL,
	"started_at" double precision NOT NULL,
	"finished_at" double precision,
	CONSTRAINT "step_runs_project_id_run_id_seq_pk" PRIMARY KEY("project_id","run_id","seq")
);
--> statement-breakpoint
ALTER TABLE "qa"."artifacts" ADD CONSTRAINT "artifacts_project_id_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","run_id") REFERENCES "qa"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa"."event_chunks" ADD CONSTRAINT "event_chunks_project_id_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","run_id") REFERENCES "qa"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa"."events" ADD CONSTRAINT "events_project_id_run_id_chunk_id_event_chunks_project_id_run_id_id_fk" FOREIGN KEY ("project_id","run_id","chunk_id") REFERENCES "qa"."event_chunks"("project_id","run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa"."jobs" ADD CONSTRAINT "jobs_project_id_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","run_id") REFERENCES "qa"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa"."lanes" ADD CONSTRAINT "lanes_project_id_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","run_id") REFERENCES "qa"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa"."lease_claims" ADD CONSTRAINT "lease_claims_project_id_lease_id_leases_project_id_id_fk" FOREIGN KEY ("project_id","lease_id") REFERENCES "qa"."leases"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa"."runs" ADD CONSTRAINT "runs_project_id_batch_id_batches_project_id_id_fk" FOREIGN KEY ("project_id","batch_id") REFERENCES "qa"."batches"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa"."step_runs" ADD CONSTRAINT "step_runs_project_id_run_id_runs_project_id_id_fk" FOREIGN KEY ("project_id","run_id") REFERENCES "qa"."runs"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "event_object_key" ON "qa"."event_chunks" USING btree ("object_key");--> statement-breakpoint
CREATE INDEX "jobs_available" ON "qa"."jobs" USING btree ("project_id","state","available_at");--> statement-breakpoint
CREATE INDEX "resource_kinds" ON "qa"."lease_resources" USING btree ("project_id","kind");--> statement-breakpoint
CREATE INDEX "runs_recent" ON "qa"."runs" USING btree ("project_id","started_at","id");