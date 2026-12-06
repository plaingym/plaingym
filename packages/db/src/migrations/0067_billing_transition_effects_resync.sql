-- SPDX-License-Identifier: AGPL-3.0-only
-- Reviewed SQL: from this release the app records billing's follow-ups in billing_transition_effects alone. Copy the
-- follow-ups recorded only as audit rows since the table was added, as its migration copied the earlier ones, and
-- each row's first published and completed audit times where the row has none yet. A row already in the table keeps
-- its values, so running this again changes nothing. Recovery and dismissal state is left as it is.
WITH created AS (
  SELECT DISTINCT ON (event.target_id) event.target_id AS id, event.gym_id, event.after AS work, event.occurred_at
  FROM audit_events AS event
  WHERE event.action = 'billing.transition.effect.created' AND jsonb_typeof(event.after) = 'object'
  ORDER BY event.target_id, event.occurred_at, event.id
)
INSERT INTO billing_transition_effects (id, gym_id, created_at, invoice_id, kind, work)
SELECT created.id, created.gym_id, created.occurred_at, invoice.id, created.work->>'kind', created.work
FROM created
JOIN invoices AS invoice ON invoice.gym_id = created.gym_id AND invoice.id::text = created.work->>'invoiceId'
WHERE created.work->>'kind' IN ('receipt', 'activate_memberships', 'reverse_credits', 'dunning', 'retry', 'refund_duplicate',
  'staff_notice')
ON CONFLICT (id) DO NOTHING;--> statement-breakpoint
UPDATE billing_transition_effects AS effect SET published_at = event.at
FROM (SELECT gym_id, target_id, min(occurred_at) AS at FROM audit_events
  WHERE action = 'billing.transition.effect.published' GROUP BY gym_id, target_id) AS event
WHERE effect.published_at IS NULL AND event.gym_id = effect.gym_id AND event.target_id = effect.id;--> statement-breakpoint
UPDATE billing_transition_effects AS effect SET completed_at = event.at
FROM (SELECT gym_id, target_id, min(occurred_at) AS at FROM audit_events
  WHERE action = 'billing.transition.effect.completed' GROUP BY gym_id, target_id) AS event
WHERE effect.completed_at IS NULL AND event.gym_id = effect.gym_id AND event.target_id = effect.id;
