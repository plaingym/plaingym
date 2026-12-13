-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "member_ranks" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
-- rollback-reviewed: Checks only the new revision column; earlier releases omit it on insert (getting its default 1) and ignore it on read.
ALTER TABLE "member_ranks" ADD CONSTRAINT "member_ranks_revision_check" CHECK ("member_ranks"."revision" > 0);