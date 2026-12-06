-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep each Checkout session a link started, taken from its start audit rows; the audit rows stay as history.
-- The earliest start of a session names its link and kind. A start whose link no longer exists in its gym, or that
-- names no session, is not copied, and neither is a session already kept.
INSERT INTO signed_link_sessions (id, gym_id, created_at, session_id, link_id, kind, started_at)
SELECT DISTINCT ON (event.gym_id, event.after->>'sessionId')
  event.id, event.gym_id, event.occurred_at, event.after->>'sessionId', link.id,
  CASE event.action WHEN 'billing.checkout.started' THEN 'checkout' ELSE 'card_setup' END, event.occurred_at
FROM audit_events AS event
JOIN signed_links AS link ON link.gym_id = event.gym_id AND link.id = event.target_id
WHERE event.action IN ('billing.checkout.started', 'billing.card_setup.started') AND event.target_type = 'signed_link'
  AND jsonb_typeof(event.after) = 'object' AND jsonb_typeof(event.after->'sessionId') = 'string'
  AND event.after->>'sessionId' <> ''
ORDER BY event.gym_id, event.after->>'sessionId', event.occurred_at, event.id
ON CONFLICT DO NOTHING;
