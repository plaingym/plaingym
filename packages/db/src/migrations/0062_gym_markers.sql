-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "gym_markers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"key" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"set_at" timestamp with time zone NOT NULL,
	CONSTRAINT "gym_markers_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "gym_markers_gym_key_subject_key" UNIQUE("gym_id","key","subject_id"),
	CONSTRAINT "gym_markers_key_check" CHECK ("gym_markers"."key" in ('auth.leftover_staff_passwords_checked', 'gym.deletion_started', 'gym.suspended', 'waiver.signature_image.claimed', 'waiver.signature_image.deleted')),
	CONSTRAINT "gym_markers_gym_subject_check" CHECK ("gym_markers"."key" not in ('auth.leftover_staff_passwords_checked', 'gym.deletion_started', 'gym.suspended') or "gym_markers"."subject_id" = "gym_markers"."gym_id")
);
--> statement-breakpoint
ALTER TABLE "gym_markers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "gym_markers" ADD CONSTRAINT "gym_markers_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "gym_markers_gym_policy" ON "gym_markers" AS PERMISSIVE FOR ALL TO "app" USING ("gym_markers"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("gym_markers"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
-- The markers so far lived only as audit rows. Each backfilled marker takes the ID of the audit row it comes from.
-- The leftover staff password cleanup ran for a gym once it has its gym audit, and a signature image's deletion was
-- decided once it has its deletion audit: like the markers set at run time, each keeps its first audit row's time.
INSERT INTO "gym_markers" ("id", "gym_id", "key", "subject_id", "set_at")
SELECT DISTINCT ON ("gym_id", "action", "target_id") "id", "gym_id", "action", "target_id", "occurred_at"
FROM "audit_events"
WHERE ("action" = 'auth.leftover_staff_passwords_checked' AND "target_id" = "gym_id")
  OR ("action" = 'waiver.signature_image.deleted' AND "target_type" = 'waiver_signature_image')
ORDER BY "gym_id", "action", "target_id", "occurred_at", "id";--> statement-breakpoint
-- A gym's latest deletion start and latest suspend: a resume is refused while the start is at or after the suspend.
-- A signature image's latest claim: a claim counts only while recent. Each takes its latest audit row's time.
INSERT INTO "gym_markers" ("id", "gym_id", "key", "subject_id", "set_at")
SELECT DISTINCT ON ("gym_id", "action", "target_id") "id", "gym_id", "action", "target_id", "occurred_at"
FROM "audit_events"
WHERE ("action" IN ('gym.deletion_started', 'gym.suspended') AND "target_id" = "gym_id")
  OR ("action" = 'waiver.signature_image.claimed' AND "target_type" = 'waiver_signature_image')
ORDER BY "gym_id", "action", "target_id", "occurred_at" DESC, "id" DESC;