-- SPDX-License-Identifier: AGPL-3.0-only
-- rollback-reviewed: A CHECK replaced below by a wider one that admits every existing row. An earlier release reads a grant with a booking and no sale as an ordinary lot: it spends, returns and expires credits from it by lot, and finds sales' grants by sale_id, which a booking grant doesn't have.
ALTER TABLE "private_credit_entries" DROP CONSTRAINT "private_credit_entries_source_check";--> statement-breakpoint
CREATE UNIQUE INDEX "private_credit_entries_grant_booking_key" ON "private_credit_entries" USING btree ("gym_id","booking_id") WHERE "private_credit_entries"."kind" = 'grant';--> statement-breakpoint
-- rollback-reviewed: Admits every existing row and adds only a grant tied to a booking instead of a sale, which an earlier release never writes and reads as an ordinary lot.
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_source_check" CHECK (
    ("private_credit_entries"."kind" in ('grant', 'reverse', 'reinstate') and "private_credit_entries"."sale_id" is not null and "private_credit_entries"."booking_id" is null) or
    ("private_credit_entries"."kind" = 'grant' and "private_credit_entries"."booking_id" is not null and "private_credit_entries"."sale_id" is null) or
    ("private_credit_entries"."kind" in ('use', 'return') and "private_credit_entries"."booking_id" is not null and "private_credit_entries"."sale_id" is null) or
    ("private_credit_entries"."kind" = 'expire' and "private_credit_entries"."sale_id" is null and "private_credit_entries"."booking_id" is null));
