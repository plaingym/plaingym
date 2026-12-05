-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "gyms" ADD COLUMN "language" text DEFAULT 'en' NOT NULL;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "gyms" ADD COLUMN "language_switcher" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "members" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "staff_profiles" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "language" text;--> statement-breakpoint
-- rollback-reviewed: Checks only the new region column; old inserts and updates omit it and leave it null, which the check accepts, and old readers ignore it.
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_region_check" CHECK ("gyms"."region" ~ '^[A-Z]{2}$');
