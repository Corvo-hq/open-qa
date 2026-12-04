CREATE TABLE "qa"."audit_decisions" (
	"project_id" text NOT NULL,
	"subject" text NOT NULL,
	"key" text NOT NULL,
	"document" jsonb NOT NULL,
	CONSTRAINT "audit_decisions_project_id_subject_key_pk" PRIMARY KEY("project_id","subject","key")
);
--> statement-breakpoint
CREATE TABLE "qa"."trial_group_receipts" (
	"project_id" text NOT NULL,
	"group_id" text NOT NULL,
	"key" text NOT NULL,
	"document" jsonb NOT NULL,
	CONSTRAINT "trial_group_receipts_project_id_group_id_key_pk" PRIMARY KEY("project_id","group_id","key")
);
--> statement-breakpoint
CREATE TABLE "qa"."trial_groups" (
	"project_id" text NOT NULL,
	"group_id" text NOT NULL,
	"flow" text NOT NULL,
	"started_at" double precision NOT NULL,
	"document" jsonb NOT NULL,
	CONSTRAINT "trial_groups_project_id_group_id_pk" PRIMARY KEY("project_id","group_id")
);
--> statement-breakpoint
ALTER TABLE "qa"."trial_group_receipts" ADD CONSTRAINT "trial_group_receipts_group" FOREIGN KEY ("project_id","group_id") REFERENCES "qa"."trial_groups"("project_id","group_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "trial_groups_flow" ON "qa"."trial_groups" USING btree ("project_id","flow","started_at");
--> statement-breakpoint
CREATE FUNCTION "qa"."reject_audit_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'QA audit tables are append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "trial_groups_append_only" BEFORE UPDATE OR DELETE ON "qa"."trial_groups"
FOR EACH ROW EXECUTE FUNCTION "qa"."reject_audit_mutation"();
--> statement-breakpoint
CREATE TRIGGER "trial_group_receipts_append_only" BEFORE UPDATE OR DELETE ON "qa"."trial_group_receipts"
FOR EACH ROW EXECUTE FUNCTION "qa"."reject_audit_mutation"();
--> statement-breakpoint
CREATE TRIGGER "audit_decisions_append_only" BEFORE UPDATE OR DELETE ON "qa"."audit_decisions"
FOR EACH ROW EXECUTE FUNCTION "qa"."reject_audit_mutation"();
