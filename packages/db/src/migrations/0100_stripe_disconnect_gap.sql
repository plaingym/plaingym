-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "stripe_disconnects" ADD COLUMN "account_reference" text;--> statement-breakpoint
ALTER TABLE "stripe_disconnects" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "stripe_disconnects" ADD COLUMN "last_event_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "stripe_disconnects" ADD COLUMN "unread_since" timestamp with time zone;--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable mode column; earlier releases omit it on insert (leaving it null) and never read or update it.
ALTER TABLE "stripe_disconnects" ADD CONSTRAINT "stripe_disconnects_mode_check" CHECK ("stripe_disconnects"."mode" in ('test', 'live'));
