-- SPDX-License-Identifier: AGPL-3.0-only
-- Losing a dispute now takes its money out of the books: each dispute record keeps the dispute's own status, what it
-- reversed and when, the invoice keeps the total, and a one-off that collects the money again names the invoice it is for.
-- A Checkout review keeps every dispute of its payment, so none is missing once staff record it, and the refunds that gave
-- back what Stripe took over the invoice's amount, so a lost dispute takes only the rest of that first. A dispute record
-- also says when the owner was alerted of it. Disputes lost before this migration keep no reversal, so nothing here
-- backfills one. The invoice's status doesn't change, so an earlier release running against this database still reads it as
-- paid and never charges it again; it leaves the new columns at their defaults on insert and ignores them on read.
ALTER TABLE "invoices" ADD COLUMN "reversed_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "collects_invoice_id" uuid;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "other_disputes" jsonb;--> statement-breakpoint
ALTER TABLE "invoice_payment_intents" ADD COLUMN "excess_refunds" jsonb;--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ADD COLUMN "reversed_amount_cents" integer;--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ADD COLUMN "reversed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoice_dispute_records" ADD COLUMN "owner_alerted_at" timestamp with time zone;--> statement-breakpoint
-- rollback-reviewed: References only the new nullable column; earlier releases never write it, and they delete no invoice on its own, only a whole gym, whose rows go together.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_collects_fk" FOREIGN KEY ("gym_id","collects_invoice_id") REFERENCES "public"."invoices"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoices_collects_idx" ON "invoices" USING btree ("gym_id","collects_invoice_id") WHERE "invoices"."collects_invoice_id" is not null;--> statement-breakpoint
CREATE INDEX "invoice_dispute_records_reversed_idx" ON "invoice_dispute_records" USING btree ("gym_id","reversed_at") WHERE "invoice_dispute_records"."reversed_at" is not null;--> statement-breakpoint
-- rollback-reviewed: Checks only the new column; earlier releases omit it on insert, which leaves its default of 0, and never update it.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_reversed_check" CHECK ("invoices"."reversed_cents" >= 0);--> statement-breakpoint
-- rollback-reviewed: Restricts only rows that set the new nullable column; earlier releases leave it null on insert, and never change an invoice's kind.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_collects_check" CHECK ("invoices"."collects_invoice_id" is null or ("invoices"."kind" = 'one_off' and "invoices"."collects_invoice_id" <> "invoices"."id"));--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable column; earlier releases leave it null on insert and never update it.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_other_disputes_check" CHECK (jsonb_typeof("invoice_payment_intents"."other_disputes") = 'array');--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable column; earlier releases leave it null on insert and never update it.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_excess_refunds_check" CHECK (jsonb_typeof("invoice_payment_intents"."excess_refunds") = 'array');--> statement-breakpoint
-- rollback-reviewed: Earlier releases leave both new columns null on insert and never update them; on a row that has them they only set payment_id to a payment, never to null.
ALTER TABLE "invoice_dispute_records" ADD CONSTRAINT "invoice_dispute_records_reversed_check" CHECK (("invoice_dispute_records"."reversed_amount_cents" is null) = ("invoice_dispute_records"."reversed_at" is null)
    and ("invoice_dispute_records"."reversed_amount_cents" is null or ("invoice_dispute_records"."reversed_amount_cents" >= 0 and "invoice_dispute_records"."payment_id" is not null)));
