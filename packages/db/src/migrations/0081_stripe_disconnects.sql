-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "expired_checkout_sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"session_id" text NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "expired_checkout_sessions_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "expired_checkout_sessions_session_key" UNIQUE("gym_id","session_id")
);
--> statement-breakpoint
ALTER TABLE "expired_checkout_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "stripe_disconnects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disconnected_at" timestamp with time zone NOT NULL,
	CONSTRAINT "stripe_disconnects_gym_id_id_key" UNIQUE("gym_id","id")
);
--> statement-breakpoint
ALTER TABLE "stripe_disconnects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "expired_checkout_sessions" ADD CONSTRAINT "expired_checkout_sessions_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_disconnects" ADD CONSTRAINT "stripe_disconnects_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stripe_disconnects_at_idx" ON "stripe_disconnects" USING btree ("gym_id","disconnected_at");--> statement-breakpoint
CREATE POLICY "expired_checkout_sessions_gym_policy" ON "expired_checkout_sessions" AS PERMISSIVE FOR ALL TO "app" USING ("expired_checkout_sessions"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("expired_checkout_sessions"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "stripe_disconnects_gym_policy" ON "stripe_disconnects" AS PERMISSIVE FOR ALL TO "app" USING ("stripe_disconnects"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("stripe_disconnects"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
-- Reviewed SQL: fills both tables from the audit rows the app read this from until now. The audit rows stay as history.
-- stripe_disconnects: one row per `integrations.stripe_removed` audit, with its ID and time.
INSERT INTO "stripe_disconnects" ("id", "gym_id", "disconnected_at")
SELECT a."id", a."gym_id", a."occurred_at" FROM "audit_events" a WHERE a."action" = 'integrations.stripe_removed'
ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
-- expired_checkout_sessions: one row per gym and session, with the time of the first audit that names it as expired:
-- * `integrations.stripe_removed`: each text in the `after.expiredSessions` list.
-- * `billing.webhook.checkout_expired`, `billing.runner.checkout_released` and `billing.webhook.expiry_finished`:
--   `after.expiredSessionId`.
-- * `billing.checkout.expired`: `after.sessionId` (earlier releases named none).
INSERT INTO "expired_checkout_sessions" ("id", "gym_id", "session_id", "recorded_at")
SELECT uuidv7(), e."gym_id", e."session"#>>'{}', min(e."occurred_at")
FROM (
  SELECT a."gym_id", a."occurred_at", CASE WHEN a."action" = 'billing.checkout.expired' THEN a."after"->'sessionId'
    ELSE a."after"->'expiredSessionId' END AS "session"
  FROM "audit_events" a
  WHERE a."action" IN ('billing.webhook.checkout_expired', 'billing.runner.checkout_released',
    'billing.webhook.expiry_finished', 'billing.checkout.expired')
  UNION ALL
  SELECT a."gym_id", a."occurred_at", s."session"
  FROM "audit_events" a
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(a."after"->'expiredSessions') = 'array'
    THEN a."after"->'expiredSessions' ELSE '[]'::jsonb END) AS s("session")
  WHERE a."action" = 'integrations.stripe_removed'
) e
WHERE jsonb_typeof(e."session") = 'string'
GROUP BY e."gym_id", e."session"#>>'{}'
ON CONFLICT ("gym_id", "session_id") DO NOTHING;