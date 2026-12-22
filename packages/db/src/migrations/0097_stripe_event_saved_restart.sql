-- SPDX-License-Identifier: AGPL-3.0-only
ALTER TABLE "stripe_event_recovery" ADD COLUMN "saved_restart_at" timestamp with time zone;
