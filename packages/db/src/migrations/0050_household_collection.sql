-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "households" ADD COLUMN "collection" text DEFAULT 'automatic' NOT NULL;--> statement-breakpoint
-- rollback-reviewed: Checks only the new collection column; old inserts and updates omit it and get its default 'automatic', and old readers ignore it.
ALTER TABLE "households" ADD CONSTRAINT "households_collection_check" CHECK ("households"."collection" in ('automatic', 'manual'));