-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "invoice_dispute_records" ADD COLUMN "disputed_amount_cents" integer;--> statement-breakpoint
-- rollback-reviewed: The column is new, so earlier releases never write it, and every existing row leaves it null.
ALTER TABLE "invoice_dispute_records" ADD CONSTRAINT "invoice_dispute_records_disputed_amount_check" CHECK ("invoice_dispute_records"."disputed_amount_cents" > 0);
