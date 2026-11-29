-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "private_availability_windows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"instructor_id" uuid NOT NULL,
	"weekday" integer NOT NULL,
	"start_minute" integer NOT NULL,
	"end_minute" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "private_availability_windows_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_availability_windows_weekday_check" CHECK ("private_availability_windows"."weekday" between 0 and 6),
	CONSTRAINT "private_availability_windows_minutes_check" CHECK ("private_availability_windows"."start_minute" between 0 and 1439 and "private_availability_windows"."end_minute" between 1 and 1440 and "private_availability_windows"."end_minute" > "private_availability_windows"."start_minute"),
	CONSTRAINT "private_availability_windows_revision_check" CHECK ("private_availability_windows"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "private_availability_windows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_booking_refunds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"booking_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "private_booking_refunds_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_booking_refunds_booking_key" UNIQUE("gym_id","booking_id")
);
--> statement-breakpoint
ALTER TABLE "private_booking_refunds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_bookings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"member_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"instructor_id" uuid NOT NULL,
	"lesson_type_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"payment" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"invoice_id" uuid,
	"hold_expires_at" timestamp with time zone,
	"request_id" uuid NOT NULL,
	"booked_by_kind" text NOT NULL,
	"booked_by" uuid,
	"rule_payment_mode" text NOT NULL,
	"rule_cutoff_hours" integer NOT NULL,
	"rule_late_cancel_keeps" boolean NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by_kind" text,
	"cancel_returned" boolean,
	"marked_at" timestamp with time zone,
	"marked_by" uuid,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "private_bookings_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_bookings_request_key" UNIQUE("gym_id","request_id"),
	CONSTRAINT "private_bookings_member_id_key" UNIQUE("gym_id","member_id","id"),
	CONSTRAINT "private_bookings_currency_check" CHECK ("private_bookings"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "private_bookings_status_check" CHECK ("private_bookings"."status" in ('held', 'confirmed', 'released', 'cancelled', 'attended', 'no_show')),
	CONSTRAINT "private_bookings_payment_check" CHECK ("private_bookings"."payment" in ('credit', 'invoice', 'checkout')),
	CONSTRAINT "private_bookings_booked_by_kind_check" CHECK ("private_bookings"."booked_by_kind" in ('staff', 'member', 'public')),
	CONSTRAINT "private_bookings_rule_payment_mode_check" CHECK ("private_bookings"."rule_payment_mode" in ('online', 'online_or_gym', 'gym')),
	CONSTRAINT "private_bookings_cancelled_by_kind_check" CHECK ("private_bookings"."cancelled_by_kind" in ('booker', 'staff', 'gym')),
	CONSTRAINT "private_bookings_amount_check" CHECK ("private_bookings"."amount_cents" >= 0),
	CONSTRAINT "private_bookings_rule_cutoff_check" CHECK ("private_bookings"."rule_cutoff_hours" between 0 and 168),
	CONSTRAINT "private_bookings_times_check" CHECK ("private_bookings"."ends_at" > "private_bookings"."starts_at"),
	CONSTRAINT "private_bookings_hold_check" CHECK (("private_bookings"."status" = 'held') = ("private_bookings"."hold_expires_at" is not null)),
	CONSTRAINT "private_bookings_held_payment_check" CHECK ("private_bookings"."status" <> 'held' or "private_bookings"."payment" = 'checkout'),
	CONSTRAINT "private_bookings_invoice_check" CHECK (("private_bookings"."payment" = 'credit') = ("private_bookings"."invoice_id" is null)),
	CONSTRAINT "private_bookings_cancelled_check" CHECK (("private_bookings"."status" = 'cancelled') = ("private_bookings"."cancelled_at" is not null)),
	CONSTRAINT "private_bookings_revision_check" CHECK ("private_bookings"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "private_bookings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_credit_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"member_id" uuid NOT NULL,
	"lesson_type_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"credits" integer NOT NULL,
	"lot_id" uuid,
	"sale_id" uuid,
	"booking_id" uuid,
	"expires_at" timestamp with time zone,
	"created_by" uuid,
	CONSTRAINT "private_credit_entries_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_credit_entries_member_id_key" UNIQUE("gym_id","member_id","id"),
	CONSTRAINT "private_credit_entries_kind_check" CHECK ("private_credit_entries"."kind" in ('grant', 'use', 'return', 'expire', 'reverse')),
	CONSTRAINT "private_credit_entries_sign_check" CHECK ("private_credit_entries"."credits" <> 0 and
    ("private_credit_entries"."kind" <> 'grant' or "private_credit_entries"."credits" > 0) and ("private_credit_entries"."kind" <> 'use' or "private_credit_entries"."credits" = -1) and
    ("private_credit_entries"."kind" <> 'return' or "private_credit_entries"."credits" = 1) and ("private_credit_entries"."kind" <> 'expire' or "private_credit_entries"."credits" < 0) and
    ("private_credit_entries"."kind" <> 'reverse' or "private_credit_entries"."credits" < 0)),
	CONSTRAINT "private_credit_entries_lot_check" CHECK (("private_credit_entries"."lot_id" is null) = ("private_credit_entries"."kind" = 'grant')),
	CONSTRAINT "private_credit_entries_expiry_check" CHECK ("private_credit_entries"."expires_at" is null or "private_credit_entries"."lot_id" is null),
	CONSTRAINT "private_credit_entries_source_check" CHECK (
    ("private_credit_entries"."kind" in ('grant', 'reverse') and "private_credit_entries"."sale_id" is not null and "private_credit_entries"."booking_id" is null) or
    ("private_credit_entries"."kind" in ('use', 'return') and "private_credit_entries"."booking_id" is not null and "private_credit_entries"."sale_id" is null) or
    ("private_credit_entries"."kind" = 'expire' and "private_credit_entries"."sale_id" is null and "private_credit_entries"."booking_id" is null))
);
--> statement-breakpoint
ALTER TABLE "private_credit_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_instructor_rates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lesson_type_id" uuid NOT NULL,
	"instructor_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "private_instructor_rates_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_instructor_rates_pair_key" UNIQUE("gym_id","lesson_type_id","instructor_id"),
	CONSTRAINT "private_instructor_rates_amount_check" CHECK ("private_instructor_rates"."amount_cents" >= 0),
	CONSTRAINT "private_instructor_rates_revision_check" CHECK ("private_instructor_rates"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "private_instructor_rates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_instructors" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"staff_profile_id" uuid NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "private_instructors_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_instructors_staff_profile_key" UNIQUE("gym_id","staff_profile_id"),
	CONSTRAINT "private_instructors_revision_check" CHECK ("private_instructors"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "private_instructors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_lesson_pack_sales" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"pack_id" uuid NOT NULL,
	"lesson_type_id" uuid NOT NULL,
	"lessons" integer NOT NULL,
	"expiry_days" integer,
	"request_id" uuid,
	CONSTRAINT "private_lesson_pack_sales_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_lesson_pack_sales_invoice_key" UNIQUE("gym_id","invoice_id"),
	CONSTRAINT "private_lesson_pack_sales_member_id_key" UNIQUE("gym_id","member_id","id"),
	CONSTRAINT "private_lesson_pack_sales_lessons_check" CHECK ("private_lesson_pack_sales"."lessons" between 1 and 50),
	CONSTRAINT "private_lesson_pack_sales_expiry_check" CHECK ("private_lesson_pack_sales"."expiry_days" is null or "private_lesson_pack_sales"."expiry_days" between 1 and 3650)
);
--> statement-breakpoint
ALTER TABLE "private_lesson_pack_sales" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_lesson_pack_tax_rates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"pack_id" uuid NOT NULL,
	"tax_rate_id" uuid NOT NULL,
	CONSTRAINT "private_lesson_pack_tax_rates_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_lesson_pack_tax_rates_pair_key" UNIQUE("gym_id","pack_id","tax_rate_id")
);
--> statement-breakpoint
ALTER TABLE "private_lesson_pack_tax_rates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_lesson_packs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lesson_type_id" uuid NOT NULL,
	"name" text NOT NULL,
	"lessons" integer NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"expiry_days" integer,
	"active" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "private_lesson_packs_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_lesson_packs_currency_check" CHECK ("private_lesson_packs"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "private_lesson_packs_name_check" CHECK (char_length("private_lesson_packs"."name") between 1 and 100),
	CONSTRAINT "private_lesson_packs_amount_check" CHECK ("private_lesson_packs"."amount_cents" >= 0),
	CONSTRAINT "private_lesson_packs_lessons_check" CHECK ("private_lesson_packs"."lessons" between 1 and 50),
	CONSTRAINT "private_lesson_packs_expiry_check" CHECK ("private_lesson_packs"."expiry_days" is null or "private_lesson_packs"."expiry_days" between 1 and 3650),
	CONSTRAINT "private_lesson_packs_revision_check" CHECK ("private_lesson_packs"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "private_lesson_packs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_lesson_type_tax_rates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lesson_type_id" uuid NOT NULL,
	"tax_rate_id" uuid NOT NULL,
	CONSTRAINT "private_lesson_type_tax_rates_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_lesson_type_tax_rates_pair_key" UNIQUE("gym_id","lesson_type_id","tax_rate_id")
);
--> statement-breakpoint
ALTER TABLE "private_lesson_type_tax_rates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_lesson_types" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"duration_minutes" integer NOT NULL,
	"currency" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "private_lesson_types_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_lesson_types_currency_check" CHECK ("private_lesson_types"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "private_lesson_types_name_check" CHECK (char_length("private_lesson_types"."name") between 1 and 100),
	CONSTRAINT "private_lesson_types_description_check" CHECK ("private_lesson_types"."description" is null or char_length("private_lesson_types"."description") <= 2000),
	CONSTRAINT "private_lesson_types_duration_check" CHECK ("private_lesson_types"."duration_minutes" between 15 and 240 and "private_lesson_types"."duration_minutes" % 15 = 0),
	CONSTRAINT "private_lesson_types_revision_check" CHECK ("private_lesson_types"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "private_lesson_types" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "private_time_off" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"instructor_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "private_time_off_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "private_time_off_times_check" CHECK ("private_time_off"."ends_at" > "private_time_off"."starts_at"),
	CONSTRAINT "private_time_off_revision_check" CHECK ("private_time_off"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "private_time_off" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- rollback-reviewed: A CHECK replaced below by one that admits every existing source. No code in this release writes the new one.
ALTER TABLE "leads" DROP CONSTRAINT "leads_source_check";--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_lessons_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_booking_audience" text DEFAULT 'anyone' NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_payment_mode" text DEFAULT 'online' NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_waivers_required" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_late_cancel_keeps" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_booking_window_days" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_min_notice_hours" integer DEFAULT 12 NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_cancel_cutoff_hours" integer DEFAULT 24 NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "private_start_step_minutes" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "private_availability_windows" ADD CONSTRAINT "private_availability_windows_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_availability_windows" ADD CONSTRAINT "private_availability_windows_instructor_fk" FOREIGN KEY ("gym_id","instructor_id") REFERENCES "public"."private_instructors"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_booking_refunds" ADD CONSTRAINT "private_booking_refunds_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_booking_refunds" ADD CONSTRAINT "private_booking_refunds_booking_fk" FOREIGN KEY ("gym_id","booking_id") REFERENCES "public"."private_bookings"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_booking_refunds" ADD CONSTRAINT "private_booking_refunds_invoice_fk" FOREIGN KEY ("gym_id","invoice_id") REFERENCES "public"."invoices"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_booked_by_auth_user_id_fk" FOREIGN KEY ("booked_by") REFERENCES "public"."auth_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_marked_by_auth_user_id_fk" FOREIGN KEY ("marked_by") REFERENCES "public"."auth_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_member_fk" FOREIGN KEY ("gym_id","member_id") REFERENCES "public"."members"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_household_fk" FOREIGN KEY ("gym_id","household_id") REFERENCES "public"."households"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_instructor_fk" FOREIGN KEY ("gym_id","instructor_id") REFERENCES "public"."private_instructors"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_type_fk" FOREIGN KEY ("gym_id","lesson_type_id") REFERENCES "public"."private_lesson_types"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_invoice_fk" FOREIGN KEY ("gym_id","household_id","invoice_id") REFERENCES "public"."invoices"("gym_id","household_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_bookings" ADD CONSTRAINT "private_bookings_currency_fk" FOREIGN KEY ("gym_id","currency") REFERENCES "public"."gyms"("id","currency") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_created_by_auth_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_sale_fk" FOREIGN KEY ("gym_id","member_id","sale_id") REFERENCES "public"."private_lesson_pack_sales"("gym_id","member_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_member_fk" FOREIGN KEY ("gym_id","member_id") REFERENCES "public"."members"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_type_fk" FOREIGN KEY ("gym_id","lesson_type_id") REFERENCES "public"."private_lesson_types"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_lot_fk" FOREIGN KEY ("gym_id","member_id","lot_id") REFERENCES "public"."private_credit_entries"("gym_id","member_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_booking_fk" FOREIGN KEY ("gym_id","member_id","booking_id") REFERENCES "public"."private_bookings"("gym_id","member_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_instructor_rates" ADD CONSTRAINT "private_instructor_rates_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_instructor_rates" ADD CONSTRAINT "private_instructor_rates_type_fk" FOREIGN KEY ("gym_id","lesson_type_id") REFERENCES "public"."private_lesson_types"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_instructor_rates" ADD CONSTRAINT "private_instructor_rates_instructor_fk" FOREIGN KEY ("gym_id","instructor_id") REFERENCES "public"."private_instructors"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_instructors" ADD CONSTRAINT "private_instructors_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_instructors" ADD CONSTRAINT "private_instructors_staff_profile_fk" FOREIGN KEY ("gym_id","staff_profile_id") REFERENCES "public"."staff_profiles"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_sales" ADD CONSTRAINT "private_lesson_pack_sales_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_sales" ADD CONSTRAINT "private_lesson_pack_sales_invoice_fk" FOREIGN KEY ("gym_id","household_id","invoice_id") REFERENCES "public"."invoices"("gym_id","household_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_sales" ADD CONSTRAINT "private_lesson_pack_sales_household_fk" FOREIGN KEY ("gym_id","household_id") REFERENCES "public"."households"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_sales" ADD CONSTRAINT "private_lesson_pack_sales_member_fk" FOREIGN KEY ("gym_id","member_id") REFERENCES "public"."members"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_sales" ADD CONSTRAINT "private_lesson_pack_sales_pack_fk" FOREIGN KEY ("gym_id","pack_id") REFERENCES "public"."private_lesson_packs"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_sales" ADD CONSTRAINT "private_lesson_pack_sales_type_fk" FOREIGN KEY ("gym_id","lesson_type_id") REFERENCES "public"."private_lesson_types"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_tax_rates" ADD CONSTRAINT "private_lesson_pack_tax_rates_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_tax_rates" ADD CONSTRAINT "private_lesson_pack_tax_rates_pack_fk" FOREIGN KEY ("gym_id","pack_id") REFERENCES "public"."private_lesson_packs"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_pack_tax_rates" ADD CONSTRAINT "private_lesson_pack_tax_rates_tax_fk" FOREIGN KEY ("gym_id","tax_rate_id") REFERENCES "public"."tax_rates"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_packs" ADD CONSTRAINT "private_lesson_packs_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_packs" ADD CONSTRAINT "private_lesson_packs_type_fk" FOREIGN KEY ("gym_id","lesson_type_id") REFERENCES "public"."private_lesson_types"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_packs" ADD CONSTRAINT "private_lesson_packs_currency_fk" FOREIGN KEY ("gym_id","currency") REFERENCES "public"."gyms"("id","currency") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_type_tax_rates" ADD CONSTRAINT "private_lesson_type_tax_rates_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_type_tax_rates" ADD CONSTRAINT "private_lesson_type_tax_rates_type_fk" FOREIGN KEY ("gym_id","lesson_type_id") REFERENCES "public"."private_lesson_types"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_type_tax_rates" ADD CONSTRAINT "private_lesson_type_tax_rates_tax_fk" FOREIGN KEY ("gym_id","tax_rate_id") REFERENCES "public"."tax_rates"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_types" ADD CONSTRAINT "private_lesson_types_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_lesson_types" ADD CONSTRAINT "private_lesson_types_currency_fk" FOREIGN KEY ("gym_id","currency") REFERENCES "public"."gyms"("id","currency") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_time_off" ADD CONSTRAINT "private_time_off_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_time_off" ADD CONSTRAINT "private_time_off_instructor_fk" FOREIGN KEY ("gym_id","instructor_id") REFERENCES "public"."private_instructors"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "private_availability_windows_instructor_idx" ON "private_availability_windows" USING btree ("gym_id","instructor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "private_bookings_invoice_key" ON "private_bookings" USING btree ("gym_id","invoice_id") WHERE "private_bookings"."invoice_id" is not null;--> statement-breakpoint
CREATE INDEX "private_bookings_instructor_idx" ON "private_bookings" USING btree ("gym_id","instructor_id","starts_at");--> statement-breakpoint
CREATE INDEX "private_bookings_member_idx" ON "private_bookings" USING btree ("gym_id","member_id","starts_at");--> statement-breakpoint
CREATE INDEX "private_bookings_household_idx" ON "private_bookings" USING btree ("gym_id","household_id","starts_at");--> statement-breakpoint
CREATE INDEX "private_bookings_hold_idx" ON "private_bookings" USING btree ("gym_id","hold_expires_at") WHERE "private_bookings"."status" = 'held';--> statement-breakpoint
CREATE UNIQUE INDEX "private_credit_entries_grant_sale_key" ON "private_credit_entries" USING btree ("gym_id","sale_id") WHERE "private_credit_entries"."kind" = 'grant';--> statement-breakpoint
CREATE UNIQUE INDEX "private_credit_entries_reverse_sale_key" ON "private_credit_entries" USING btree ("gym_id","sale_id") WHERE "private_credit_entries"."kind" = 'reverse';--> statement-breakpoint
CREATE UNIQUE INDEX "private_credit_entries_use_booking_key" ON "private_credit_entries" USING btree ("gym_id","booking_id") WHERE "private_credit_entries"."kind" = 'use';--> statement-breakpoint
CREATE UNIQUE INDEX "private_credit_entries_return_booking_key" ON "private_credit_entries" USING btree ("gym_id","booking_id") WHERE "private_credit_entries"."kind" = 'return';--> statement-breakpoint
CREATE UNIQUE INDEX "private_credit_entries_expire_lot_key" ON "private_credit_entries" USING btree ("gym_id","lot_id") WHERE "private_credit_entries"."kind" = 'expire';--> statement-breakpoint
CREATE INDEX "private_credit_entries_member_idx" ON "private_credit_entries" USING btree ("gym_id","member_id","created_at");--> statement-breakpoint
CREATE INDEX "private_credit_entries_lot_idx" ON "private_credit_entries" USING btree ("gym_id","lot_id") WHERE "private_credit_entries"."lot_id" is not null;--> statement-breakpoint
CREATE INDEX "private_credit_entries_expiry_idx" ON "private_credit_entries" USING btree ("gym_id","expires_at") WHERE "private_credit_entries"."lot_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "private_lesson_pack_sales_request_key" ON "private_lesson_pack_sales" USING btree ("gym_id","request_id") WHERE "private_lesson_pack_sales"."request_id" is not null;--> statement-breakpoint
CREATE INDEX "private_time_off_instructor_idx" ON "private_time_off" USING btree ("gym_id","instructor_id","starts_at");--> statement-breakpoint
-- rollback-reviewed: Checks only the new private lesson columns; old inserts use their in-range defaults and old readers ignore them.
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_private_lessons_check" CHECK ("gyms"."private_booking_audience" in ('anyone', 'members')
    and "gyms"."private_payment_mode" in ('online', 'online_or_gym', 'gym')
    and "gyms"."private_booking_window_days" between 1 and 365 and "gyms"."private_min_notice_hours" between 0 and 168
    and "gyms"."private_cancel_cutoff_hours" between 0 and 168 and "gyms"."private_start_step_minutes" in (15, 30, 60));--> statement-breakpoint
-- rollback-reviewed: This widens the allowed lead sources with private_lesson, which no code in this release writes; this release's reader (leadSourceSchema) already accepts it.
ALTER TABLE "leads" ADD CONSTRAINT "leads_source_check" CHECK ("leads"."source" in ('trial_form', 'join', 'drop_in', 'private_lesson', 'walk_in', 'referral', 'phone', 'other'));--> statement-breakpoint
CREATE POLICY "private_availability_windows_gym_policy" ON "private_availability_windows" AS PERMISSIVE FOR ALL TO "app" USING ("private_availability_windows"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_availability_windows"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_booking_refunds_gym_policy" ON "private_booking_refunds" AS PERMISSIVE FOR ALL TO "app" USING ("private_booking_refunds"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_booking_refunds"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_bookings_gym_policy" ON "private_bookings" AS PERMISSIVE FOR ALL TO "app" USING ("private_bookings"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_bookings"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_credit_entries_gym_policy" ON "private_credit_entries" AS PERMISSIVE FOR ALL TO "app" USING ("private_credit_entries"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_credit_entries"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_instructor_rates_gym_policy" ON "private_instructor_rates" AS PERMISSIVE FOR ALL TO "app" USING ("private_instructor_rates"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_instructor_rates"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_instructors_gym_policy" ON "private_instructors" AS PERMISSIVE FOR ALL TO "app" USING ("private_instructors"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_instructors"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_lesson_pack_sales_gym_policy" ON "private_lesson_pack_sales" AS PERMISSIVE FOR ALL TO "app" USING ("private_lesson_pack_sales"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_lesson_pack_sales"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_lesson_pack_tax_rates_gym_policy" ON "private_lesson_pack_tax_rates" AS PERMISSIVE FOR ALL TO "app" USING ("private_lesson_pack_tax_rates"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_lesson_pack_tax_rates"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_lesson_packs_gym_policy" ON "private_lesson_packs" AS PERMISSIVE FOR ALL TO "app" USING ("private_lesson_packs"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_lesson_packs"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_lesson_type_tax_rates_gym_policy" ON "private_lesson_type_tax_rates" AS PERMISSIVE FOR ALL TO "app" USING ("private_lesson_type_tax_rates"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_lesson_type_tax_rates"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_lesson_types_gym_policy" ON "private_lesson_types" AS PERMISSIVE FOR ALL TO "app" USING ("private_lesson_types"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_lesson_types"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "private_time_off_gym_policy" ON "private_time_off" AS PERMISSIVE FOR ALL TO "app" USING ("private_time_off"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("private_time_off"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);