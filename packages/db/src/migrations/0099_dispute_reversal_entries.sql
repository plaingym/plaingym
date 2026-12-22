-- SPDX-License-Identifier: AGPL-3.0-only
-- What each lost dispute took out of the books, as dated changes, which the reports read from now on.
CREATE TABLE "dispute_reversal_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"dispute_record_id" uuid NOT NULL,
	"amount_cents" integer NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "dispute_reversal_entries_gym_id_id_key" UNIQUE("gym_id","id")
);
--> statement-breakpoint
ALTER TABLE "dispute_reversal_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "dispute_reversal_entries" ADD CONSTRAINT "dispute_reversal_entries_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dispute_reversal_entries" ADD CONSTRAINT "dispute_reversal_entries_record_fk" FOREIGN KEY ("gym_id","dispute_record_id") REFERENCES "public"."invoice_dispute_records"("gym_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dispute_reversal_entries_record_idx" ON "dispute_reversal_entries" USING btree ("gym_id","dispute_record_id");--> statement-breakpoint
CREATE INDEX "dispute_reversal_entries_occurred_idx" ON "dispute_reversal_entries" USING btree ("gym_id","occurred_at");--> statement-breakpoint
CREATE POLICY "dispute_reversal_entries_gym_policy" ON "dispute_reversal_entries" AS PERMISSIVE FOR ALL TO "app" USING ("dispute_reversal_entries"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("dispute_reversal_entries"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
-- Reviewed SQL: one entry for each reversal there is, also one that refunds left at 0, on its own day and with its present
-- amount, so every month reads as it did before the upgrade.
INSERT INTO "dispute_reversal_entries" ("id", "gym_id", "dispute_record_id", "amount_cents", "occurred_at")
SELECT uuidv7(), r."gym_id", r."id", r."reversed_amount_cents", r."reversed_at"
FROM "invoice_dispute_records" r WHERE r."reversed_at" IS NOT NULL;