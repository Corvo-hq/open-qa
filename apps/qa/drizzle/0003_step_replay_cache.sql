CREATE TABLE "qa"."cache_entries" (
	"project_id" text NOT NULL,
	"cache_key" text NOT NULL,
	"version" integer NOT NULL,
	"entry" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cache_entries_project_id_cache_key_version_pk" PRIMARY KEY("project_id","cache_key","version"),
	CONSTRAINT "cache_version_positive" CHECK ("qa"."cache_entries"."version" > 0)
);
