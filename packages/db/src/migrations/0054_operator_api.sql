-- SPDX-License-Identifier: AGPL-3.0-only
-- rollback-reviewed: Replaced below by a check that also allows 'deleting'. The previous release resolves and runs jobs only for an 'active' gym, so it treats a 'deleting' gym as unreachable, and its deletion marks the gym again before removing it.
ALTER TABLE "gyms" DROP CONSTRAINT "gyms_status_check";--> statement-breakpoint
-- rollback-reviewed: Replaced below by a check that also allows the 'operator' actor. The previous release writes only user, system and device actors, and reads the actor kind as text.
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_actor_check";--> statement-breakpoint
-- rollback-reviewed: Replaced below by a check that also allows the 'operator' actor with no user and no device; every row the previous release writes still passes it.
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_actor_reference_check";--> statement-breakpoint
ALTER TABLE "gym_domains" ADD COLUMN "verification_token" text;--> statement-breakpoint
-- rollback-reviewed: Widens the previous check by 'deleting'; every status the previous release writes ('active', 'suspended') still passes it.
ALTER TABLE "gyms" ADD CONSTRAINT "gyms_status_check" CHECK ("gyms"."status" in ('active', 'suspended', 'deleting'));--> statement-breakpoint
-- rollback-reviewed: Widens the previous check by 'operator'; every actor the previous release writes still passes it.
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_check" CHECK ("audit_events"."actor_kind" in ('user', 'system', 'device', 'operator'));--> statement-breakpoint
-- rollback-reviewed: Widens the previous check by the 'operator' actor with no user and no device; every row the previous release writes still passes it.
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_reference_check" CHECK (("audit_events"."actor_kind" = 'user' and "audit_events"."actor_user_id" is not null and "audit_events"."actor_device_id" is null)
    or ("audit_events"."actor_kind" = 'device' and "audit_events"."actor_device_id" is not null and "audit_events"."actor_user_id" is null)
    or ("audit_events"."actor_kind" in ('system', 'operator') and "audit_events"."actor_user_id" is null and "audit_events"."actor_device_id" is null));--> statement-breakpoint
-- Before this migration only a gym deletion set 'suspended' (a deletion under way, or one that failed partway and is
-- retried), so every such gym is 'deleting' now and 'suspended' is left for a gym paused with its data kept.
UPDATE "gyms" SET "status" = 'deleting' WHERE "status" = 'suspended';--> statement-breakpoint
-- Every hostname stored before this migration resolves, whether or not it has a verified time, so each one without
-- one counts as verified from now on.
UPDATE "gym_domains" SET "verified_at" = now() WHERE "verified_at" IS NULL;
