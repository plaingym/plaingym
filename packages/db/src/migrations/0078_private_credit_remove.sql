-- SPDX-License-Identifier: AGPL-3.0-only
-- rollback-reviewed: A CHECK replaced below by a wider one that admits every existing row and every row an earlier release writes.
ALTER TABLE "private_credit_entries" DROP CONSTRAINT "private_credit_entries_kind_check";--> statement-breakpoint
-- rollback-reviewed: A CHECK replaced below by a wider one that admits every existing row and every row an earlier release writes.
ALTER TABLE "private_credit_entries" DROP CONSTRAINT "private_credit_entries_sign_check";--> statement-breakpoint
-- rollback-reviewed: A CHECK replaced below by a wider one that admits every existing row and every row an earlier release writes.
ALTER TABLE "private_credit_entries" DROP CONSTRAINT "private_credit_entries_source_check";--> statement-breakpoint
ALTER TABLE "private_credit_entries" ADD COLUMN "reason" text;--> statement-breakpoint
-- rollback-reviewed: A CHECK on the column added above. An earlier release never writes the column or a remove entry, so each row it writes passes.
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_reason_check" CHECK (("private_credit_entries"."reason" is not null) = ("private_credit_entries"."kind" = 'remove') and
    ("private_credit_entries"."reason" is null or char_length("private_credit_entries"."reason") <= 500));--> statement-breakpoint
-- rollback-reviewed: Adds the remove kind. Every balance, booking, refund and expiry of release 1.2 sums a lot's entries whatever their kind, so a removed credit stays removed. Its staff credit history (privateCreditKindSchema) rejects the kind: while rolled back, a page of history with a removal doesn't load (CHANGELOG.md, Upgrade notes).
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_kind_check" CHECK ("private_credit_entries"."kind" in ('grant', 'use', 'return', 'expire', 'reverse', 'reinstate', 'remove'));--> statement-breakpoint
-- rollback-reviewed: Admits every existing row and adds only the sign of remove, which an earlier release never writes.
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_sign_check" CHECK ("private_credit_entries"."credits" <> 0 and
    ("private_credit_entries"."kind" <> 'grant' or "private_credit_entries"."credits" > 0) and ("private_credit_entries"."kind" <> 'use' or "private_credit_entries"."credits" = -1) and
    ("private_credit_entries"."kind" <> 'return' or "private_credit_entries"."credits" = 1) and ("private_credit_entries"."kind" <> 'expire' or "private_credit_entries"."credits" < 0) and
    ("private_credit_entries"."kind" <> 'reverse' or "private_credit_entries"."credits" < 0) and ("private_credit_entries"."kind" <> 'reinstate' or "private_credit_entries"."credits" > 0) and
    ("private_credit_entries"."kind" <> 'remove' or "private_credit_entries"."credits" < 0));--> statement-breakpoint
-- rollback-reviewed: Admits every existing row and adds only remove, with no sale or booking like expire, which an earlier release never writes.
ALTER TABLE "private_credit_entries" ADD CONSTRAINT "private_credit_entries_source_check" CHECK (
    ("private_credit_entries"."kind" in ('grant', 'reverse', 'reinstate') and "private_credit_entries"."sale_id" is not null and "private_credit_entries"."booking_id" is null) or
    ("private_credit_entries"."kind" = 'grant' and "private_credit_entries"."booking_id" is not null and "private_credit_entries"."sale_id" is null) or
    ("private_credit_entries"."kind" in ('use', 'return') and "private_credit_entries"."booking_id" is not null and "private_credit_entries"."sale_id" is null) or
    ("private_credit_entries"."kind" in ('expire', 'remove') and "private_credit_entries"."sale_id" is null and "private_credit_entries"."booking_id" is null));