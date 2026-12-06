-- SPDX-License-Identifier: AGPL-3.0-only
-- Copy each stored event's dispatch recovery from its reset and exhaustion audit rows; the audit rows stay as history.
-- The row takes the event's own ID. Resets count from the latest exhaustion (a reset stamped at it counts, as before),
-- or all of them before the first one. The latest of those resets gives its own clock read (`after.at`, else its stamp)
-- and its stamp, ordered by stamp and then ID. The last dispatch stamp covers every reset and exhaustion. Audit rows
-- naming no stored event of their gym are not copied.
WITH dispatch AS (
  SELECT audit.gym_id, audit.target_id, max(audit.occurred_at) AS last_stamp,
    max(audit.occurred_at) FILTER (WHERE audit.action = 'billing.webhook.dispatch_recovery_exhausted') AS exhausted_at
  FROM audit_events AS audit
  WHERE audit.action IN ('billing.webhook.dispatch_retried', 'billing.webhook.dispatch_recovery_exhausted')
  GROUP BY audit.gym_id, audit.target_id
)
INSERT INTO stripe_event_recovery (id, gym_id, event_id, resets, last_reset_at, last_reset_stamp, exhausted_at,
  last_dispatch_stamp)
SELECT event.id, event.gym_id, event.id,
  (SELECT count(*)::integer FROM audit_events AS reset WHERE reset.gym_id = dispatch.gym_id
    AND reset.action = 'billing.webhook.dispatch_retried' AND reset.target_id = dispatch.target_id
    AND reset.occurred_at >= coalesce(dispatch.exhausted_at, '-infinity'::timestamptz)),
  latest.own_at, latest.stamp, dispatch.exhausted_at, dispatch.last_stamp
FROM dispatch
JOIN stripe_events AS event ON event.gym_id = dispatch.gym_id AND event.id = dispatch.target_id
LEFT JOIN LATERAL (
  -- Only a valid UTC ISO time, as resets write it, is read as the reset's own time; anything else (an impossible date
  -- included) counts by its stamp, so no audit row can fail the upgrade.
  SELECT coalesce(CASE WHEN reset.after->>'at' ~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?Z$'
      AND pg_input_is_valid(reset.after->>'at', 'timestamptz')
      THEN (reset.after->>'at')::timestamptz END, reset.occurred_at) AS own_at,
    reset.occurred_at AS stamp
  FROM audit_events AS reset
  WHERE reset.gym_id = dispatch.gym_id AND reset.action = 'billing.webhook.dispatch_retried'
    AND reset.target_id = dispatch.target_id
    AND reset.occurred_at >= coalesce(dispatch.exhausted_at, '-infinity'::timestamptz)
  ORDER BY reset.occurred_at DESC, reset.id DESC LIMIT 1
) AS latest ON true;
