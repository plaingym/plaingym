-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "display_documents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"title" text NOT NULL,
	"kind" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"file_key" text,
	"content_type" text,
	"bytes" integer,
	"pages" integer,
	"position" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "display_documents_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "display_documents_kind_check" CHECK ("display_documents"."kind" in ('text', 'pdf', 'image')),
	CONSTRAINT "display_documents_title_check" CHECK (char_length("display_documents"."title") between 1 and 200),
	CONSTRAINT "display_documents_content_check" CHECK ((
    "display_documents"."kind" = 'text' and length(trim("display_documents"."body")) > 0 and char_length("display_documents"."body") <= 10000
    and "display_documents"."file_key" is null and "display_documents"."content_type" is null and "display_documents"."bytes" is null and "display_documents"."pages" is null
  ) or (
    "display_documents"."kind" = 'pdf' and "display_documents"."body" = '' and "display_documents"."file_key" is not null and "display_documents"."file_key" like "display_documents"."gym_id"::text || '/displays/documents/%.pdf'
    and "display_documents"."content_type" = 'application/pdf'
    and "display_documents"."pages" is not null and "display_documents"."pages" between 1 and 20
    and "display_documents"."bytes" is not null and "display_documents"."bytes" between 1 and 10485760
  ) or (
    "display_documents"."kind" = 'image' and "display_documents"."body" = '' and "display_documents"."file_key" is not null and "display_documents"."file_key" like "display_documents"."gym_id"::text || '/displays/documents/%'
    and "display_documents"."content_type" in ('image/png', 'image/jpeg') and "display_documents"."pages" is null
    and "display_documents"."bytes" is not null and "display_documents"."bytes" between 1 and 10485760
  )),
	CONSTRAINT "display_documents_position_check" CHECK ("display_documents"."position" >= 0),
	CONSTRAINT "display_documents_revision_check" CHECK ("display_documents"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "display_documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "display_settings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"link_token" text,
	"link_created_at" timestamp with time zone,
	"leaderboard_enabled" boolean DEFAULT false NOT NULL,
	"leaderboard_include_minors" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "display_settings_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "display_settings_gym_key" UNIQUE("gym_id"),
	CONSTRAINT "display_settings_link_check" CHECK (("display_settings"."link_token" is null) = ("display_settings"."link_created_at" is null)
    and ("display_settings"."link_token" is null or "display_settings"."link_token" ~ '^[A-Za-z0-9_-]{43}$')),
	CONSTRAINT "display_settings_revision_check" CHECK ("display_settings"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "display_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "round_timers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"public_key" text NOT NULL,
	"rounds" integer NOT NULL,
	"round_seconds" integer NOT NULL,
	"rest_seconds" integer DEFAULT 0 NOT NULL,
	"prep_seconds" integer DEFAULT 0 NOT NULL,
	"warning_seconds" integer DEFAULT 0 NOT NULL,
	"run_status" text DEFAULT 'idle' NOT NULL,
	"run_started_at" timestamp with time zone,
	"run_elapsed_ms" integer DEFAULT 0 NOT NULL,
	"run_revision" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "round_timers_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "round_timers_public_key_key" UNIQUE("gym_id","public_key"),
	CONSTRAINT "round_timers_name_check" CHECK (char_length("round_timers"."name") between 1 and 100),
	CONSTRAINT "round_timers_public_key_check" CHECK ("round_timers"."public_key" ~ '^[A-Za-z0-9_-]{22}$'),
	CONSTRAINT "round_timers_bounds_check" CHECK ("round_timers"."rounds" between 1 and 50 and "round_timers"."round_seconds" between 10 and 3600
    and "round_timers"."rest_seconds" between 0 and 600 and "round_timers"."prep_seconds" between 0 and 60
    and "round_timers"."warning_seconds" between 0 and 60 and "round_timers"."warning_seconds" < "round_timers"."round_seconds"),
	CONSTRAINT "round_timers_run_status_check" CHECK ("round_timers"."run_status" in ('idle', 'running', 'paused')),
	CONSTRAINT "round_timers_run_state_check" CHECK ("round_timers"."run_elapsed_ms" >= 0 and (
    ("round_timers"."run_status" = 'idle' and "round_timers"."run_started_at" is null and "round_timers"."run_elapsed_ms" = 0)
    or ("round_timers"."run_status" = 'running' and "round_timers"."run_started_at" is not null)
    or ("round_timers"."run_status" = 'paused' and "round_timers"."run_started_at" is null))),
	CONSTRAINT "round_timers_run_revision_check" CHECK ("round_timers"."run_revision" > 0),
	CONSTRAINT "round_timers_revision_check" CHECK ("round_timers"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "round_timers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "members" ADD COLUMN "leaderboard_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "display_documents" ADD CONSTRAINT "display_documents_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "display_settings" ADD CONSTRAINT "display_settings_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "round_timers" ADD CONSTRAINT "round_timers_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "display_documents_gym_position_idx" ON "display_documents" USING btree ("gym_id","position");--> statement-breakpoint
CREATE POLICY "display_documents_gym_policy" ON "display_documents" AS PERMISSIVE FOR ALL TO "app" USING ("display_documents"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("display_documents"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "display_settings_gym_policy" ON "display_settings" AS PERMISSIVE FOR ALL TO "app" USING ("display_settings"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("display_settings"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "round_timers_gym_policy" ON "round_timers" AS PERMISSIVE FOR ALL TO "app" USING ("round_timers"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("round_timers"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);