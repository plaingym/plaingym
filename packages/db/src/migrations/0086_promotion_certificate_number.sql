-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "member_ranks" ADD COLUMN "certificate_number" text;--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable certificate_number column; earlier releases omit it on insert (leaving it null) and ignore it on read.
ALTER TABLE "member_ranks" ADD CONSTRAINT "member_ranks_certificate_number_check" CHECK (char_length("member_ranks"."certificate_number") between 1 and 100);