-- SPDX-License-Identifier: AGPL-3.0-only
-- Reviewed SQL: from this release the app keeps billing's follow-up recovery and dismissal state in
-- billing_transition_effects alone. Until now it recorded them only as audit rows, so recompute each row's
-- dismissed_at, staff_retried_at, exhausted_at and recovery_resets from its audit rows in the same gym, by the rules of
-- the table's own migration: the first dismissal, the last staff retry, the last exhaustion no staff retry names as
-- the one it closed, and the automatic resets after the last staff retry. Only rows whose values differ are written,
-- and running this again changes nothing.
WITH state AS (
  SELECT effect.gym_id, effect.id,
    (SELECT min(event.occurred_at) FROM audit_events AS event WHERE event.gym_id = effect.gym_id
      AND event.action = 'billing.transition.effect.dismissed' AND event.target_id = effect.id) AS dismissed_at,
    staff.retried_at AS staff_retried_at,
    (SELECT event.occurred_at FROM audit_events AS event WHERE event.gym_id = effect.gym_id
      AND event.action = 'billing.transition.effect.recovery_exhausted' AND event.target_id = effect.id
      AND NOT EXISTS (SELECT 1 FROM audit_events AS retry WHERE retry.gym_id = event.gym_id
        AND retry.action = 'billing.transition.effect.staff_retried' AND retry.target_id = event.target_id
        AND retry.after->>'exhaustedId' = event.id::text)
      ORDER BY event.occurred_at DESC, event.id DESC LIMIT 1) AS exhausted_at,
    (SELECT count(*)::integer FROM audit_events AS event WHERE event.gym_id = effect.gym_id
      AND event.action = 'billing.transition.effect.retried' AND event.target_id = effect.id
      AND event.occurred_at > coalesce(staff.retried_at, '-infinity'::timestamptz)) AS recovery_resets
  FROM billing_transition_effects AS effect
  CROSS JOIN LATERAL (SELECT max(event.occurred_at) AS retried_at FROM audit_events AS event WHERE event.gym_id = effect.gym_id
    AND event.action = 'billing.transition.effect.staff_retried' AND event.target_id = effect.id) AS staff
)
UPDATE billing_transition_effects AS effect SET dismissed_at = state.dismissed_at, staff_retried_at = state.staff_retried_at,
  exhausted_at = state.exhausted_at, recovery_resets = state.recovery_resets
FROM state
WHERE state.gym_id = effect.gym_id AND state.id = effect.id
  AND (effect.dismissed_at, effect.staff_retried_at, effect.exhausted_at, effect.recovery_resets)
    IS DISTINCT FROM (state.dismissed_at, state.staff_retried_at, state.exhausted_at, state.recovery_resets);
