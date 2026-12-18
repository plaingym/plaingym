-- SPDX-License-Identifier: AGPL-3.0-only
-- A completed Checkout whose payment the app couldn't record gets a review row that names its session, what didn't match
-- and what Stripe reports. An earlier release omits the new columns on insert (leaving them null) and ignores them on read;
-- it keeps refusing to charge such an invoice while the invoice stores the completed session.
-- rollback-reviewed: Dropped only to be added again at the end of this migration with the one new reason checkout_refused; every reason an earlier release writes is still accepted, and it reads review rows only by the reasons it knows.
ALTER TABLE "invoice_payment_intents" DROP CONSTRAINT "invoice_payment_intents_review_reason_check";--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "checkout_session_id" text;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "mismatch" text;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "reported_amount_cents" bigint;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "reported_currency" text;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "refund_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "dispute_id" text;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "dispute_status" text;--> statement-breakpoint
-- rollback-reviewed: A partial unique index over the new checkout_refused reason only, which earlier releases never write, so no insert of theirs can meet it.
CREATE UNIQUE INDEX "invoice_payment_intents_refused_key" ON "invoice_payment_intents" USING btree ("gym_id","payment_intent_id") WHERE "invoice_payment_intents"."review_reason" = 'checkout_refused';--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable mismatch column; earlier releases omit it on insert (leaving it null) and ignore it on read.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_mismatch_check" CHECK ("invoice_payment_intents"."mismatch" in ('invoice', 'customer', 'currency', 'amount', 'unresolved'));--> statement-breakpoint
-- rollback-reviewed: Requires the four new columns only with the new checkout_refused reason; earlier releases write neither, and their rows leave all four null, which every other reason accepts.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_refused_check" CHECK (num_nonnulls("invoice_payment_intents"."checkout_session_id", "invoice_payment_intents"."mismatch", "invoice_payment_intents"."reported_amount_cents", "invoice_payment_intents"."reported_currency")
    = case when "invoice_payment_intents"."review_reason" = 'checkout_refused' then 4 else 0 end);--> statement-breakpoint
-- rollback-reviewed: Checks only new nullable columns; earlier releases omit both on insert (leaving them null) and ignore them on read.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_refund_reported_check" CHECK ("invoice_payment_intents"."refund_reported_at" is null or "invoice_payment_intents"."checkout_session_id" is not null);--> statement-breakpoint
-- rollback-reviewed: Checks only new nullable columns; earlier releases omit all three on insert (leaving them null) and ignore them on read.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_dispute_check" CHECK (("invoice_payment_intents"."dispute_id" is null) = ("invoice_payment_intents"."dispute_status" is null)
    and ("invoice_payment_intents"."dispute_id" is null or "invoice_payment_intents"."checkout_session_id" is not null));--> statement-breakpoint
-- rollback-reviewed: Replaces the check with one that also accepts checkout_refused; every reason an earlier release writes is still accepted, and it reads review rows only by the reasons it knows.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_review_reason_check" CHECK ("invoice_payment_intents"."review_reason" in ('customer_mismatch', 'pending', 'attempt_resolved', 'checkout_refused'));
