-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "gym_restores" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"restore_audit_id" uuid NOT NULL,
	"completed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "gym_restores_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "gym_restores_audit_key" UNIQUE("gym_id","restore_audit_id")
);
--> statement-breakpoint
ALTER TABLE "gym_restores" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "invoice_payment_intents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"payment_intent_id" text NOT NULL,
	"kind" text NOT NULL,
	"sequence" integer,
	"stripe_test_switch_id" text,
	"review_reason" text,
	"resolved_at" timestamp with time zone,
	"resolved_code" text,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "invoice_payment_intents_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "invoice_payment_intents_kind_check" CHECK ("invoice_payment_intents"."kind" in ('processing', 'late', 'review')),
	CONSTRAINT "invoice_payment_intents_review_reason_check" CHECK ("invoice_payment_intents"."review_reason" in ('customer_mismatch', 'pending', 'attempt_resolved')),
	CONSTRAINT "invoice_payment_intents_review_check" CHECK (("invoice_payment_intents"."kind" = 'review') = ("invoice_payment_intents"."review_reason" is not null)),
	CONSTRAINT "invoice_payment_intents_sequence_check" CHECK ("invoice_payment_intents"."sequence" is null or "invoice_payment_intents"."sequence" > 0),
	CONSTRAINT "invoice_payment_intents_resolved_check" CHECK ("invoice_payment_intents"."resolved_code" is null or "invoice_payment_intents"."resolved_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "stripe_event_recovery" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event_id" uuid NOT NULL,
	"resets" integer DEFAULT 0 NOT NULL,
	"last_reset_at" timestamp with time zone,
	"last_reset_stamp" timestamp with time zone,
	"exhausted_at" timestamp with time zone,
	"last_dispatch_stamp" timestamp with time zone,
	CONSTRAINT "stripe_event_recovery_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "stripe_event_recovery_event_key" UNIQUE("gym_id","event_id"),
	CONSTRAINT "stripe_event_recovery_resets_check" CHECK ("stripe_event_recovery"."resets" >= 0)
);
--> statement-breakpoint
ALTER TABLE "stripe_event_recovery" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "unsaved_payment_methods" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"household_id" uuid NOT NULL,
	"processor_id" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_invoice_id" uuid,
	"skipped_at" timestamp with time zone,
	"skip_mandate_id" text,
	"skip_setup_id" text,
	"collection_completed_at" timestamp with time zone,
	"collection_outcome" text,
	CONSTRAINT "unsaved_payment_methods_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "unsaved_payment_methods_processor_key" UNIQUE("gym_id","household_id","processor_id"),
	CONSTRAINT "unsaved_payment_methods_outcome_check" CHECK ("unsaved_payment_methods"."collection_outcome" in ('completed', 'abandoned', 'unlinked')),
	CONSTRAINT "unsaved_payment_methods_collection_check" CHECK (("unsaved_payment_methods"."collection_outcome" is null) = ("unsaved_payment_methods"."collection_completed_at" is null)),
	CONSTRAINT "unsaved_payment_methods_revoked_check" CHECK ("unsaved_payment_methods"."revoked_invoice_id" is null or "unsaved_payment_methods"."revoked_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "unsaved_payment_methods" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "signed_link_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"session_id" text NOT NULL,
	"link_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "signed_link_sessions_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "signed_link_sessions_session_key" UNIQUE("gym_id","session_id"),
	CONSTRAINT "signed_link_sessions_kind_check" CHECK ("signed_link_sessions"."kind" in ('checkout', 'card_setup'))
);
--> statement-breakpoint
ALTER TABLE "signed_link_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "class_pack_sales" ADD COLUMN "credits_not_granted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "dunning_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "dunning_retry_days" jsonb;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "retries_stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "first_refunded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "reserved_mode" text;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "reserved_job_id" uuid;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "released_missing" boolean;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "missing_found_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "missing_found_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "missing_failed_before_found_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "release_corrected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "reversed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "staff_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "duplicate_reserved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "legacy_app_reservation" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "gym_restores" ADD CONSTRAINT "gym_restores_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gym_restores" ADD CONSTRAINT "gym_restores_audit_fk" FOREIGN KEY ("gym_id","restore_audit_id") REFERENCES "public"."audit_events"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_invoice_fk" FOREIGN KEY ("gym_id","invoice_id") REFERENCES "public"."invoices"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_event_recovery" ADD CONSTRAINT "stripe_event_recovery_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unsaved_payment_methods" ADD CONSTRAINT "unsaved_payment_methods_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unsaved_payment_methods" ADD CONSTRAINT "unsaved_payment_methods_household_fk" FOREIGN KEY ("gym_id","household_id") REFERENCES "public"."households"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unsaved_payment_methods" ADD CONSTRAINT "unsaved_payment_methods_invoice_fk" FOREIGN KEY ("gym_id","household_id","revoked_invoice_id") REFERENCES "public"."invoices"("gym_id","household_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signed_link_sessions" ADD CONSTRAINT "signed_link_sessions_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signed_link_sessions" ADD CONSTRAINT "signed_link_sessions_link_fk" FOREIGN KEY ("gym_id","link_id") REFERENCES "public"."signed_links"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gym_restores_completed_idx" ON "gym_restores" USING btree ("gym_id","completed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_payment_intents_processing_key" ON "invoice_payment_intents" USING btree ("gym_id","invoice_id","payment_intent_id") WHERE "invoice_payment_intents"."kind" = 'processing';--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_payment_intents_late_key" ON "invoice_payment_intents" USING btree ("gym_id","invoice_id","payment_intent_id","stripe_test_switch_id") WHERE "invoice_payment_intents"."kind" = 'late' and "invoice_payment_intents"."stripe_test_switch_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_payment_intents_late_live_key" ON "invoice_payment_intents" USING btree ("gym_id","invoice_id","payment_intent_id") WHERE "invoice_payment_intents"."kind" = 'late' and "invoice_payment_intents"."stripe_test_switch_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "invoice_payment_intents_review_key" ON "invoice_payment_intents" USING btree ("gym_id","invoice_id","payment_intent_id","review_reason") WHERE "invoice_payment_intents"."kind" = 'review';--> statement-breakpoint
CREATE INDEX "invoice_payment_intents_open_idx" ON "invoice_payment_intents" USING btree ("gym_id","kind","recorded_at") WHERE "invoice_payment_intents"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "signed_link_sessions_link_idx" ON "signed_link_sessions" USING btree ("gym_id","link_id");--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable dunning_retry_days column; old inserts omit it and old readers ignore it, with no change to existing invoice values.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_dunning_retry_days_check" CHECK ("invoices"."dunning_retry_days" is null or jsonb_typeof("invoices"."dunning_retry_days") = 'array');--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable reserved_mode column; old inserts omit it and old readers ignore it, with no change to existing attempt values.
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_reserved_mode_check" CHECK ("payment_attempts"."reserved_mode" in ('automatic', 'retry', 'staff'));--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable reserved_job_id and reserved_mode columns; old inserts omit both and old readers ignore them, with no change to existing attempt values.
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_reserved_job_check" CHECK ("payment_attempts"."reserved_job_id" is null or "payment_attempts"."reserved_mode" = 'retry');--> statement-breakpoint
CREATE POLICY "gym_restores_gym_policy" ON "gym_restores" AS PERMISSIVE FOR ALL TO "app" USING ("gym_restores"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("gym_restores"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_payment_intents_gym_policy" ON "invoice_payment_intents" AS PERMISSIVE FOR ALL TO "app" USING ("invoice_payment_intents"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("invoice_payment_intents"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "stripe_event_recovery_gym_policy" ON "stripe_event_recovery" AS PERMISSIVE FOR ALL TO "app" USING ("stripe_event_recovery"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("stripe_event_recovery"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "unsaved_payment_methods_gym_policy" ON "unsaved_payment_methods" AS PERMISSIVE FOR ALL TO "app" USING ("unsaved_payment_methods"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("unsaved_payment_methods"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "signed_link_sessions_gym_policy" ON "signed_link_sessions" AS PERMISSIVE FOR ALL TO "app" USING ("signed_link_sessions"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("signed_link_sessions"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);