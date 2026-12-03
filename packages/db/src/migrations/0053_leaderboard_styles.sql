-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "members" ADD COLUMN "leaderboard_photo" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "display_settings" ADD COLUMN "leaderboard_style" text DEFAULT 'podium' NOT NULL;--> statement-breakpoint
ALTER TABLE "display_settings" ADD COLUMN "leaderboard_photos" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- rollback-reviewed: Checks only the new leaderboard_style column; old inserts and updates omit it and get its default 'podium', and old readers ignore it.
ALTER TABLE "display_settings" ADD CONSTRAINT "display_settings_leaderboard_style_check" CHECK ("display_settings"."leaderboard_style" in ('list', 'podium', 'pips', 'week_grid', 'race', 'pulse'));