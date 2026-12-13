-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "members" ADD COLUMN "staff_notes" text;--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable staff notes column; old inserts and updates never write it and old readers ignore it.
ALTER TABLE "members" ADD CONSTRAINT "members_staff_notes_length_check" CHECK (char_length("members"."staff_notes") <= 5000);