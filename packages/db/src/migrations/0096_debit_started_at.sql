-- SPDX-License-Identifier: AGPL-3.0-only
-- An earlier release omits the column on insert, leaving it null: recorded_at, the app's time, says when its debit began.
ALTER TABLE "invoice_payment_intents" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
-- 0089 made created_at equal recorded_at on the rows it found. One that differs was written since, by a nightly build that
-- stored the database's time for the debit's start there.
UPDATE "invoice_payment_intents" SET "started_at" = "created_at" WHERE "kind" = 'processing' AND "created_at" <> "recorded_at";--> statement-breakpoint
-- A debit recorded in the future was recorded by an app clock ahead of the database's, which times every later erasure:
-- one soon after this upgrade would look older than the debit. The debit began before now, so now is its latest start.
-- Not where a member's erasure is in the future too: the same app clock timed both, so recorded_at orders them.
UPDATE "invoice_payment_intents" AS "debit" SET "started_at" = clock_timestamp()
WHERE "debit"."kind" = 'processing' AND "debit"."started_at" IS NULL AND "debit"."recorded_at" > clock_timestamp() AND NOT EXISTS (
  SELECT 1 FROM "invoices" INNER JOIN "members" ON "members"."gym_id" = "invoices"."gym_id" AND "members"."household_id" = "invoices"."household_id"
  WHERE "invoices"."gym_id" = "debit"."gym_id" AND "invoices"."id" = "debit"."invoice_id" AND "members"."anonymized_at" > clock_timestamp());
