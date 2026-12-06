-- SPDX-License-Identifier: AGPL-3.0-only
-- Copy each completed restore from its audit row into the gym's restore records, keeping the audit row's ID, so a
-- billing restore check finds the latest restore without searching audit rows. The audit rows stay as history.
INSERT INTO gym_restores (id, gym_id, created_at, restore_audit_id, completed_at)
SELECT event.id, event.gym_id, event.occurred_at, event.id, event.occurred_at
FROM audit_events AS event
WHERE event.action = 'restore.completed'
ON CONFLICT DO NOTHING;
