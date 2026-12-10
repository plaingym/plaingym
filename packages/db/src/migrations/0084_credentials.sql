-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "credential_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"type_id" uuid NOT NULL,
	"member_id" uuid,
	"staff_profile_id" uuid,
	"number" text,
	"issued_on" date,
	"expires_on" date,
	"provider" text,
	"reference" text,
	"status" text NOT NULL,
	"proof_key" text,
	"submitted_by" uuid,
	"verified_by" uuid,
	"verified_at" timestamp with time zone,
	"rejection_reason" text,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "credential_records_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "credential_records_holder_check" CHECK (("credential_records"."member_id" is null) <> ("credential_records"."staff_profile_id" is null)),
	CONSTRAINT "credential_records_status_check" CHECK ("credential_records"."status" in ('pending', 'current', 'rejected', 'revoked')),
	CONSTRAINT "credential_records_number_check" CHECK (char_length("credential_records"."number") between 1 and 100),
	CONSTRAINT "credential_records_provider_check" CHECK (char_length("credential_records"."provider") between 1 and 200),
	CONSTRAINT "credential_records_reference_check" CHECK (char_length("credential_records"."reference") between 1 and 200),
	CONSTRAINT "credential_records_rejection_check" CHECK ("credential_records"."rejection_reason" is null or ("credential_records"."status" = 'rejected' and char_length("credential_records"."rejection_reason") between 1 and 500)),
	CONSTRAINT "credential_records_dates_check" CHECK ("credential_records"."issued_on" is null or "credential_records"."expires_on" is null or "credential_records"."issued_on" <= "credential_records"."expires_on"),
	CONSTRAINT "credential_records_verified_check" CHECK (("credential_records"."verified_by" is null or "credential_records"."verified_at" is not null)),
	CONSTRAINT "credential_records_revision_check" CHECK ("credential_records"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "credential_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "credential_reminder_sends" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"record_id" uuid NOT NULL,
	"step" integer NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	CONSTRAINT "credential_reminder_sends_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "credential_reminder_sends_step_key" UNIQUE("gym_id","record_id","step"),
	CONSTRAINT "credential_reminder_sends_step_check" CHECK ("credential_reminder_sends"."step" between 0 and 365)
);
--> statement-breakpoint
ALTER TABLE "credential_reminder_sends" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "credential_settings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dashboard_tile" boolean DEFAULT false NOT NULL,
	"staff_digest" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "credential_settings_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "credential_settings_gym_key" UNIQUE("gym_id"),
	CONSTRAINT "credential_settings_revision_check" CHECK ("credential_settings"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "credential_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "credential_type_class_tags" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"type_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	CONSTRAINT "credential_type_class_tags_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "credential_type_class_tags_pair_key" UNIQUE("gym_id","type_id","tag_id")
);
--> statement-breakpoint
ALTER TABLE "credential_type_class_tags" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "credential_types" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"holders" text DEFAULT 'members' NOT NULL,
	"has_number" boolean DEFAULT false NOT NULL,
	"expires" boolean DEFAULT true NOT NULL,
	"validity_months" integer,
	"restricted" boolean DEFAULT false NOT NULL,
	"allows_proof" boolean DEFAULT false NOT NULL,
	"allows_self_submission" boolean DEFAULT false NOT NULL,
	"proof_retention" text DEFAULT 'keep' NOT NULL,
	"reminder_days" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"remind_on_day" boolean DEFAULT false NOT NULL,
	"warn" boolean DEFAULT false NOT NULL,
	"required_to_check_in" boolean DEFAULT false NOT NULL,
	"check_in_grace_days" integer DEFAULT 14 NOT NULL,
	"check_in_required_since" timestamp with time zone,
	"required_for_promotion" boolean DEFAULT false NOT NULL,
	"required_to_coach" text DEFAULT 'off' NOT NULL,
	"archived_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "credential_types_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "credential_types_holders_check" CHECK ("credential_types"."holders" in ('members', 'staff', 'both')),
	CONSTRAINT "credential_types_proof_retention_check" CHECK ("credential_types"."proof_retention" in ('keep', 'delete_on_approval')),
	CONSTRAINT "credential_types_required_to_coach_check" CHECK ("credential_types"."required_to_coach" in ('off', 'all', 'tags')),
	CONSTRAINT "credential_types_name_check" CHECK (char_length("credential_types"."name") between 1 and 100),
	CONSTRAINT "credential_types_validity_check" CHECK ("credential_types"."validity_months" between 1 and 600),
	CONSTRAINT "credential_types_grace_check" CHECK ("credential_types"."check_in_grace_days" between 0 and 365),
	CONSTRAINT "credential_types_restricted_check" CHECK (not "credential_types"."restricted" or (not "credential_types"."has_number" and not "credential_types"."allows_proof" and not "credential_types"."allows_self_submission")),
	CONSTRAINT "credential_types_reminder_days_check" CHECK (cardinality("credential_types"."reminder_days") = 0 or (
    array_ndims("credential_types"."reminder_days") = 1 and array_lower("credential_types"."reminder_days", 1) = 1
    and cardinality("credential_types"."reminder_days") between 1 and 5 and array_position("credential_types"."reminder_days", null) is null
    and 1 <= all("credential_types"."reminder_days") and 365 >= all("credential_types"."reminder_days"))),
	CONSTRAINT "credential_types_check_in_since_check" CHECK (not "credential_types"."required_to_check_in" or "credential_types"."check_in_required_since" is not null),
	CONSTRAINT "credential_types_revision_check" CHECK ("credential_types"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "credential_types" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "credential_records" ADD CONSTRAINT "credential_records_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_records" ADD CONSTRAINT "credential_records_submitted_by_auth_user_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."auth_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_records" ADD CONSTRAINT "credential_records_verified_by_auth_user_id_fk" FOREIGN KEY ("verified_by") REFERENCES "public"."auth_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_records" ADD CONSTRAINT "credential_records_type_fk" FOREIGN KEY ("gym_id","type_id") REFERENCES "public"."credential_types"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_records" ADD CONSTRAINT "credential_records_member_fk" FOREIGN KEY ("gym_id","member_id") REFERENCES "public"."members"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_records" ADD CONSTRAINT "credential_records_staff_profile_fk" FOREIGN KEY ("gym_id","staff_profile_id") REFERENCES "public"."staff_profiles"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_reminder_sends" ADD CONSTRAINT "credential_reminder_sends_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_reminder_sends" ADD CONSTRAINT "credential_reminder_sends_record_fk" FOREIGN KEY ("gym_id","record_id") REFERENCES "public"."credential_records"("gym_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_settings" ADD CONSTRAINT "credential_settings_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_type_class_tags" ADD CONSTRAINT "credential_type_class_tags_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_type_class_tags" ADD CONSTRAINT "credential_type_class_tags_type_fk" FOREIGN KEY ("gym_id","type_id") REFERENCES "public"."credential_types"("gym_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_type_class_tags" ADD CONSTRAINT "credential_type_class_tags_tag_fk" FOREIGN KEY ("gym_id","tag_id") REFERENCES "public"."class_tags"("gym_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credential_types" ADD CONSTRAINT "credential_types_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credential_records_expiry_idx" ON "credential_records" USING btree ("gym_id","expires_on");--> statement-breakpoint
CREATE INDEX "credential_records_member_idx" ON "credential_records" USING btree ("gym_id","member_id","type_id") WHERE "credential_records"."member_id" is not null;--> statement-breakpoint
CREATE INDEX "credential_records_staff_profile_idx" ON "credential_records" USING btree ("gym_id","staff_profile_id","type_id") WHERE "credential_records"."staff_profile_id" is not null;--> statement-breakpoint
CREATE INDEX "credential_records_type_idx" ON "credential_records" USING btree ("gym_id","type_id");--> statement-breakpoint
CREATE UNIQUE INDEX "credential_types_name_key" ON "credential_types" USING btree ("gym_id","name") WHERE "credential_types"."archived_at" is null;--> statement-breakpoint
CREATE POLICY "credential_records_gym_policy" ON "credential_records" AS PERMISSIVE FOR ALL TO "app" USING ("credential_records"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("credential_records"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "credential_reminder_sends_gym_policy" ON "credential_reminder_sends" AS PERMISSIVE FOR ALL TO "app" USING ("credential_reminder_sends"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("credential_reminder_sends"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "credential_settings_gym_policy" ON "credential_settings" AS PERMISSIVE FOR ALL TO "app" USING ("credential_settings"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("credential_settings"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "credential_type_class_tags_gym_policy" ON "credential_type_class_tags" AS PERMISSIVE FOR ALL TO "app" USING ("credential_type_class_tags"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("credential_type_class_tags"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "credential_types_gym_policy" ON "credential_types" AS PERMISSIVE FOR ALL TO "app" USING ("credential_types"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("credential_types"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);