-- SPDX-License-Identifier: AGPL-3.0-only
-- An earlier release omits the new columns on insert and gets their defaults: the database's time for a member's join, no
-- failure code, and a debit staff didn't release.
ALTER TABLE "members" ADD COLUMN "household_joined_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL;--> statement-breakpoint
-- No earlier time of joining is known for an existing member.
UPDATE "members" SET "household_joined_at" = "created_at";--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "staff_released" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable failure_code column; earlier releases omit it on insert (leaving it null) and ignore it on read.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_failure_code_check" CHECK ("invoice_payment_intents"."failure_code" in ('declined', 'canceled', 'provider_error', 'insufficient_funds', 'payment_method_unusable'));--> statement-breakpoint
-- rollback-reviewed: Checks only the new failure_code and staff_released columns; earlier releases omit both on insert (null and false, which every kind accepts) and ignore them on read.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_outcome_check" CHECK ("invoice_payment_intents"."kind" = 'processing' or ("invoice_payment_intents"."failure_code" is null and not "invoice_payment_intents"."staff_released"));--> statement-breakpoint
-- A processing row's created_at now says when its debit began. Until now that was recorded_at, taken under the invoice's
-- lock: created_at was the start of the transaction, before any wait for that lock, or a later time when history filled it in.
UPDATE "invoice_payment_intents" SET "created_at" = "recorded_at" WHERE "kind" = 'processing' AND "created_at" <> "recorded_at";
