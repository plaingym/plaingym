-- SPDX-License-Identifier: AGPL-3.0-only
-- Existing refunds, and those an earlier release records, keep null: nothing says what they gave back. No check holds the
-- column to amount_cents, which an earlier release lowers alone when it splits a refund after a rollback.
ALTER TABLE "refunds" ADD COLUMN "overcharge_cents" integer;--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable overcharge_cents column; earlier releases omit it on insert (leaving it null), never update it and ignore it on read.
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_overcharge_check" CHECK ("refunds"."overcharge_cents" >= 0);
