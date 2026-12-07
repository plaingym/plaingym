-- SPDX-License-Identifier: AGPL-3.0-only
-- rollback-reviewed: Replaced below by a stricter check of the same name, so no new value can be stored.
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_dunning_retry_days_check";--> statement-breakpoint
CREATE INDEX "invoice_payment_intents_invoice_idx" ON "invoice_payment_intents" USING btree ("gym_id","invoice_id","payment_intent_id");--> statement-breakpoint
CREATE INDEX "invoice_dispute_records_payment_idx" ON "invoice_dispute_records" USING btree ("gym_id","payment_id");--> statement-breakpoint
-- rollback-reviewed: The previous minor release never writes this table, and every writer and backfill since numbers exactly the processing rows.
ALTER TABLE "invoice_payment_intents" ADD CONSTRAINT "invoice_payment_intents_processing_check" CHECK (("invoice_payment_intents"."kind" = 'processing') = ("invoice_payment_intents"."sequence" is not null));--> statement-breakpoint
-- rollback-reviewed: The previous minor release never writes this column, and every list since is the gym's own retry days, which the gyms table already checks.
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_dunning_retry_days_check" CHECK ("invoices"."dunning_retry_days" is null or (jsonb_typeof("invoices"."dunning_retry_days") = 'array'
    and not jsonb_path_exists("invoices"."dunning_retry_days", 'strict $[*] ? (!(@.type() == "number" && @ >= 1 && @.floor() == @))', '{}', true)));--> statement-breakpoint
-- rollback-reviewed: The previous minor release never writes this table, and every writer and backfill since records a skip's IDs only with its time.
ALTER TABLE "unsaved_payment_methods" ADD CONSTRAINT "unsaved_payment_methods_skipped_check" CHECK (("unsaved_payment_methods"."skip_mandate_id" is null and "unsaved_payment_methods"."skip_setup_id" is null) or "unsaved_payment_methods"."skipped_at" is not null);