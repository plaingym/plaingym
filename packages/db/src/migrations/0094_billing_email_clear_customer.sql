-- SPDX-License-Identifier: AGPL-3.0-only
-- Clears queued before this migration keep a null customer: only the household's customer today is known for them.
ALTER TABLE "erasure_billing_email_clears" ADD COLUMN "stripe_customer_id" text;--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable stripe_customer_id column; earlier releases omit it on insert (leaving it null) and ignore it on read.
ALTER TABLE "erasure_billing_email_clears" ADD CONSTRAINT "erasure_billing_email_clears_customer_check" CHECK ("erasure_billing_email_clears"."stripe_customer_id" ~ '^cus_[A-Za-z0-9_]+$');
