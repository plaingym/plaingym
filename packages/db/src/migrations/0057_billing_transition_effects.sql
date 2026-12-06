-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "billing_transition_effects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"work" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"exhausted_at" timestamp with time zone,
	"staff_retried_at" timestamp with time zone,
	"recovery_resets" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "billing_transition_effects_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "billing_transition_effects_kind_check" CHECK ("billing_transition_effects"."kind" in ('receipt', 'activate_memberships', 'reverse_credits', 'dunning', 'retry', 'refund_duplicate', 'staff_notice')),
	CONSTRAINT "billing_transition_effects_work_check" CHECK (jsonb_typeof("billing_transition_effects"."work") = 'object'),
	CONSTRAINT "billing_transition_effects_resets_check" CHECK ("billing_transition_effects"."recovery_resets" >= 0)
);
--> statement-breakpoint
ALTER TABLE "billing_transition_effects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "accepted" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_transition_effects" ADD CONSTRAINT "billing_transition_effects_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_transition_effects" ADD CONSTRAINT "billing_transition_effects_invoice_fk" FOREIGN KEY ("gym_id","invoice_id") REFERENCES "public"."invoices"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_transition_effects_unpublished_idx" ON "billing_transition_effects" USING btree ("gym_id","created_at") WHERE "billing_transition_effects"."published_at" is null;--> statement-breakpoint
CREATE INDEX "billing_transition_effects_open_idx" ON "billing_transition_effects" USING btree ("gym_id","id") WHERE "billing_transition_effects"."published_at" is not null and "billing_transition_effects"."completed_at" is null and "billing_transition_effects"."dismissed_at" is null;--> statement-breakpoint
CREATE INDEX "billing_transition_effects_exhausted_idx" ON "billing_transition_effects" USING btree ("gym_id","exhausted_at") WHERE "billing_transition_effects"."exhausted_at" is not null and "billing_transition_effects"."completed_at" is null and "billing_transition_effects"."dismissed_at" is null;--> statement-breakpoint
CREATE INDEX "billing_transition_effects_invoice_idx" ON "billing_transition_effects" USING btree ("gym_id","invoice_id");--> statement-breakpoint
CREATE POLICY "billing_transition_effects_gym_policy" ON "billing_transition_effects" AS PERMISSIVE FOR ALL TO "app" USING ("billing_transition_effects"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("billing_transition_effects"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
-- Copy each follow-up from its audit rows, keeping its ID; the audit rows stay as history. An instruction whose
-- invoice no longer exists in its gym, or whose kind is unknown, could never run and is not copied.
WITH created AS (
  SELECT DISTINCT ON (event.target_id) event.target_id AS id, event.gym_id, event.after AS work, event.occurred_at
  FROM audit_events AS event
  WHERE event.action = 'billing.transition.effect.created' AND jsonb_typeof(event.after) = 'object'
  ORDER BY event.target_id, event.occurred_at, event.id
)
INSERT INTO billing_transition_effects (id, gym_id, created_at, invoice_id, kind, work, published_at, completed_at,
  dismissed_at, exhausted_at, staff_retried_at, recovery_resets)
SELECT created.id, created.gym_id, created.occurred_at, invoice.id, created.work->>'kind', created.work,
  (SELECT min(event.occurred_at) FROM audit_events AS event WHERE event.gym_id = created.gym_id
    AND event.action = 'billing.transition.effect.published' AND event.target_id = created.id),
  (SELECT min(event.occurred_at) FROM audit_events AS event WHERE event.gym_id = created.gym_id
    AND event.action = 'billing.transition.effect.completed' AND event.target_id = created.id),
  (SELECT min(event.occurred_at) FROM audit_events AS event WHERE event.gym_id = created.gym_id
    AND event.action = 'billing.transition.effect.dismissed' AND event.target_id = created.id),
  (SELECT event.occurred_at FROM audit_events AS event WHERE event.gym_id = created.gym_id
    AND event.action = 'billing.transition.effect.recovery_exhausted' AND event.target_id = created.id
    AND NOT EXISTS (SELECT 1 FROM audit_events AS retry WHERE retry.gym_id = event.gym_id
      AND retry.action = 'billing.transition.effect.staff_retried' AND retry.target_id = event.target_id
      AND retry.after->>'exhaustedId' = event.id::text)
    ORDER BY event.occurred_at DESC, event.id DESC LIMIT 1),
  staff.retried_at,
  (SELECT count(*)::integer FROM audit_events AS event WHERE event.gym_id = created.gym_id
    AND event.action = 'billing.transition.effect.retried' AND event.target_id = created.id
    AND event.occurred_at > coalesce(staff.retried_at, '-infinity'::timestamptz))
FROM created
JOIN invoices AS invoice ON invoice.gym_id = created.gym_id AND invoice.id::text = created.work->>'invoiceId'
CROSS JOIN LATERAL (SELECT max(event.occurred_at) AS retried_at FROM audit_events AS event WHERE event.gym_id = created.gym_id
  AND event.action = 'billing.transition.effect.staff_retried' AND event.target_id = created.id) AS staff
WHERE created.work->>'kind' IN ('receipt', 'activate_memberships', 'reverse_credits', 'dunning', 'retry', 'refund_duplicate',
  'staff_notice');--> statement-breakpoint
-- Payments recorded before the column are accepted unless their audit explicitly marked them as duplicates.
UPDATE payments AS payment SET accepted = false
FROM audit_events AS event
WHERE event.gym_id = payment.gym_id AND event.action = 'billing.payment.recorded' AND event.target_id = payment.id
  AND event.after->'accepted' = 'false'::jsonb;
