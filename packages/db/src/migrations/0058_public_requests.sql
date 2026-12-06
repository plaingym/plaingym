-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "public_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"action" text NOT NULL,
	"request_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	CONSTRAINT "public_requests_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "public_requests_member_key" UNIQUE("gym_id","member_id"),
	CONSTRAINT "public_requests_action_check" CHECK ("public_requests"."action" in ('public.trial.received', 'public.drop_in.admitted', 'public.privates.received'))
);
--> statement-breakpoint
ALTER TABLE "public_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "public_requests" ADD CONSTRAINT "public_requests_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "public_requests" ADD CONSTRAINT "public_requests_member_fk" FOREIGN KEY ("gym_id","member_id") REFERENCES "public"."members"("gym_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "public_requests_lookup_idx" ON "public_requests" USING btree ("gym_id","action","request_id","created_at","id");--> statement-breakpoint
CREATE POLICY "public_requests_gym_policy" ON "public_requests" AS PERMISSIVE FOR ALL TO "app" USING ("public_requests"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("public_requests"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
-- Reviewed backfill: every earlier public intake that carried a request ID, from its audit, for a member that still
-- exists and isn't erased. The audit's own ID and time keep the order a repeated request saw before.
INSERT INTO "public_requests" ("id", "gym_id", "created_at", "action", "request_id", "member_id")
SELECT DISTINCT ON (event.gym_id, event.target_id) event.id, event.gym_id, event.occurred_at, event.action,
  (event.after->>'requestId')::uuid, event.target_id
FROM "audit_events" AS event
JOIN "members" AS member ON member.gym_id = event.gym_id AND member.id = event.target_id
WHERE event.action IN ('public.trial.received', 'public.drop_in.admitted', 'public.privates.received')
  AND event.target_type = 'member' AND member.anonymized_at IS NULL
  AND event.after->>'requestId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
ORDER BY event.gym_id, event.target_id, event.occurred_at DESC, event.id DESC;
