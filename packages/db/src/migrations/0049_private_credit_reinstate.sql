-- SPDX-License-Identifier: AGPL-3.0-only
-- rollback-reviewed: A CHECK replaced below by a wider one. private_credit_entries comes from 0048, which ships in the same minor as this migration; no released version reads or writes the table.
ALTER TABLE "private_credit_entries" DROP CONSTRAINT "private_credit_entries_kind_check";--> statement-breakpoint
-- rollback-reviewed: A CHECK replaced below by a wider one. private_credit_entries comes from 0048, which ships in the same minor as this migration; no released version reads or writes the table.
ALTER TABLE "private_credit_entries" DROP CONSTRAINT "private_credit_entries_sign_check";--> statement-breakpoint
-- rollback-reviewed: A CHECK replaced below by a wider one. private_credit_entries comes from 0048, which ships in the same minor as this migration; no released version reads or writes the table.
ALTER TABLE "private_credit_entries" DROP CONSTRAINT "private_credit_entries_source_check";--> statement-breakpoint
-- rollback-reviewed: A sale may be reversed again after a reinstatement, so its one-reverse unique index goes; the app counts reverse and reinstate pairs under the invoice lock. The index comes from 0048, which ships in the same minor; no released version relies on it.
DROP INDEX "private_credit_entries_reverse_sale_key";--> statement-breakpoint
CREATE INDEX "private_credit_entries_refund_sale_idx" ON "private_credit_entries" USING btree ("gym_id","sale_id") WHERE "private_credit_entries"."kind" in ('reverse', 'reinstate');--> statement-breakpoint
-- rollback-reviewed: Widens the allowed kinds with reinstate on a table from 0048, which ships in the same minor; no released version reads it, and this release's reader (privateCreditKindSchema) accepts reinstate.
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_kind_check" CHECK ("private_credit_entries"."kind" in ('grant', 'use', 'return', 'expire', 'reverse', 'reinstate'));--> statement-breakpoint
-- rollback-reviewed: Admits every existing row and adds only the sign of reinstate, on a table from 0048, which ships in the same minor; no released version reads it.
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_sign_check" CHECK ("private_credit_entries"."credits" <> 0 and
    ("private_credit_entries"."kind" <> 'grant' or "private_credit_entries"."credits" > 0) and ("private_credit_entries"."kind" <> 'use' or "private_credit_entries"."credits" = -1) and
    ("private_credit_entries"."kind" <> 'return' or "private_credit_entries"."credits" = 1) and ("private_credit_entries"."kind" <> 'expire' or "private_credit_entries"."credits" < 0) and
    ("private_credit_entries"."kind" <> 'reverse' or "private_credit_entries"."credits" < 0) and ("private_credit_entries"."kind" <> 'reinstate' or "private_credit_entries"."credits" > 0));--> statement-breakpoint
-- rollback-reviewed: Admits every existing row and adds only the source of reinstate, on a table from 0048, which ships in the same minor; no released version reads it.
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_source_check" CHECK (
    ("private_credit_entries"."kind" in ('grant', 'reverse', 'reinstate') and "private_credit_entries"."sale_id" is not null and "private_credit_entries"."booking_id" is null) or
    ("private_credit_entries"."kind" in ('use', 'return') and "private_credit_entries"."booking_id" is not null and "private_credit_entries"."sale_id" is null) or
    ("private_credit_entries"."kind" = 'expire' and "private_credit_entries"."sale_id" is null and "private_credit_entries"."booking_id" is null));