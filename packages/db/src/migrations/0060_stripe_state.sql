-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "gym_stripe_states" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"saved_mode" text,
	"last_saved_mode" text,
	"switch_snapshot_id" uuid,
	"switch_snapshot_reason" text,
	"test_switch_id" uuid,
	"test_switched_at" timestamp with time zone,
	CONSTRAINT "gym_stripe_states_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "gym_stripe_states_gym_key" UNIQUE("gym_id"),
	CONSTRAINT "gym_stripe_states_saved_mode_check" CHECK ("gym_stripe_states"."saved_mode" in ('test', 'live')),
	CONSTRAINT "gym_stripe_states_last_saved_mode_check" CHECK ("gym_stripe_states"."last_saved_mode" in ('test', 'live')),
	CONSTRAINT "gym_stripe_states_switch_snapshot_reason_check" CHECK ("gym_stripe_states"."switch_snapshot_reason" in ('stripe_test_cleared', 'stripe_removed', 'stripe_mode_changed'))
);
--> statement-breakpoint
ALTER TABLE "gym_stripe_states" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "household_stripe_customers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"household_id" uuid NOT NULL,
	"customer_id" text NOT NULL,
	"linked_at" timestamp with time zone,
	"link_source" text,
	"adopted_at" timestamp with time zone,
	CONSTRAINT "household_stripe_customers_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "household_stripe_customers_customer_key" UNIQUE("gym_id","household_id","customer_id"),
	CONSTRAINT "household_stripe_customers_link_source_check" CHECK ("household_stripe_customers"."link_source" in ('created', 'matched'))
);
--> statement-breakpoint
ALTER TABLE "household_stripe_customers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "invoice_dispute_records" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"dispute_id" text NOT NULL,
	"payment_id" uuid,
	"test_closed_at" timestamp with time zone,
	CONSTRAINT "invoice_dispute_records_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "invoice_dispute_records_dispute_key" UNIQUE("gym_id","invoice_id","dispute_id")
);
--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_method_imports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"payment_method_id" uuid NOT NULL,
	"imported_at" timestamp with time zone NOT NULL,
	CONSTRAINT "payment_method_imports_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "payment_method_imports_payment_method_key" UNIQUE("gym_id","payment_method_id")
);
--> statement-breakpoint
ALTER TABLE "payment_method_imports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "stripe_customer_creations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"household_id" uuid NOT NULL,
	"generation_id" uuid,
	"reservation_id" uuid,
	"request_hash" text,
	"reserved_at" timestamp with time zone,
	"attempt_id" uuid,
	"attempt_at" timestamp with time zone,
	"released_attempt_id" uuid,
	"ambiguous_at" timestamp with time zone,
	"ambiguous_reservation_id" uuid,
	"held_reservation_id" uuid,
	"last_reserved_at" timestamp with time zone,
	CONSTRAINT "stripe_customer_creations_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "stripe_customer_creations_household_key" UNIQUE("gym_id","household_id")
);
--> statement-breakpoint
ALTER TABLE "stripe_customer_creations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "gym_stripe_states" ADD CONSTRAINT "gym_stripe_states_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "household_stripe_customers" ADD CONSTRAINT "household_stripe_customers_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "household_stripe_customers" ADD CONSTRAINT "household_stripe_customers_household_fk" FOREIGN KEY ("gym_id","household_id") REFERENCES "public"."households"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ADD CONSTRAINT "invoice_dispute_records_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ADD CONSTRAINT "invoice_dispute_records_invoice_fk" FOREIGN KEY ("gym_id","invoice_id") REFERENCES "public"."invoices"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ADD CONSTRAINT "invoice_dispute_records_payment_fk" FOREIGN KEY ("gym_id","payment_id") REFERENCES "public"."payments"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_method_imports" ADD CONSTRAINT "payment_method_imports_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_method_imports" ADD CONSTRAINT "payment_method_imports_payment_method_fk" FOREIGN KEY ("gym_id","payment_method_id") REFERENCES "public"."payment_methods"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_customer_creations" ADD CONSTRAINT "stripe_customer_creations_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_customer_creations" ADD CONSTRAINT "stripe_customer_creations_household_fk" FOREIGN KEY ("gym_id","household_id") REFERENCES "public"."households"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "gym_stripe_states_gym_policy" ON "gym_stripe_states" AS PERMISSIVE FOR ALL TO "app" USING ("gym_stripe_states"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("gym_stripe_states"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "household_stripe_customers_gym_policy" ON "household_stripe_customers" AS PERMISSIVE FOR ALL TO "app" USING ("household_stripe_customers"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("household_stripe_customers"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "invoice_dispute_records_gym_policy" ON "invoice_dispute_records" AS PERMISSIVE FOR ALL TO "app" USING ("invoice_dispute_records"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("invoice_dispute_records"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "payment_method_imports_gym_policy" ON "payment_method_imports" AS PERMISSIVE FOR ALL TO "app" USING ("payment_method_imports"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("payment_method_imports"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "stripe_customer_creations_gym_policy" ON "stripe_customer_creations" AS PERMISSIVE FOR ALL TO "app" USING ("stripe_customer_creations"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("stripe_customer_creations"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);