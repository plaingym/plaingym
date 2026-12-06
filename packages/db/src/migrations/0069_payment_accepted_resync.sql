-- SPDX-License-Identifier: AGPL-3.0-only
-- Reviewed SQL: from this release a payment's acceptance is its `accepted` field, and the app no longer reads it from
-- the `billing.payment.recorded` audit row. A payment recorded after the column was added and before this release
-- took the default, whatever its audit says: set the field false for every payment whose audit says `accepted: false`,
-- as the migration that added the column did. Only a payment still marked accepted changes, so running this again
-- changes nothing. The audit rows are left as they are.
UPDATE payments AS payment SET accepted = false
FROM audit_events AS event
WHERE payment.accepted AND event.gym_id = payment.gym_id AND event.action = 'billing.payment.recorded'
  AND event.target_id = payment.id AND event.after->'accepted' = 'false'::jsonb;
