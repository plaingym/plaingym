-- SPDX-License-Identifier: AGPL-3.0-only
-- Reviewed SQL: fills stripe_customer_creations from the audit rows that held this state until now, read as the app
-- read them, so a customer creation or campaign match in progress across the upgrade acts as before. Audit rows stay as
-- history. Only audits naming a household that still exists in the same gym count; each such household gets one row.
-- * generation_id: the household's newest `billing.customer.unlinked` audit (newest by created_at, then ID). Its ID is
--   part of the next creation's Stripe idempotency key and request hash, so it is kept as is.
-- * The reservation: the newest `billing.customer.creation_reserved` audit recording that generation
--   (`after.unlinked`, absent before any unlink), with its `after.requestHash` and time. A reservation of an older
--   generation is left out: it belonged to the old customer.
-- * The attempt: the newest `billing.customer.creation_retried` audit when it names that reservation, else the
--   reservation itself; released when the newest `billing.customer.creation_released` audit names that attempt.
-- * The ambiguity hold: the newest `link_campaign.customer_match_ambiguous` audit, only when it is newer than the
--   generation's unlink (by created_at to the millisecond, then ID), with the reservation it names (or null).
-- * held_reservation_id: the reservation, when a `link_campaign.customer_match_held` audit names it.
-- * last_reserved_at: the time of the newest reservation in any generation.
WITH "creation_audits" AS (
  SELECT a."id", a."gym_id", a."target_id" AS "household_id", a."action", a."after", a."created_at", a."occurred_at"
  FROM "audit_events" a
  JOIN "households" h ON h."gym_id" = a."gym_id" AND h."id" = a."target_id"
  WHERE a."target_type" = 'household' AND a."action" IN ('billing.customer.unlinked', 'billing.customer.creation_reserved',
    'billing.customer.creation_retried', 'billing.customer.creation_released', 'link_campaign.customer_match_ambiguous',
    'link_campaign.customer_match_held')
), "newest" AS (
  SELECT DISTINCT ON ("gym_id", "household_id", "action") *
  FROM "creation_audits"
  ORDER BY "gym_id", "household_id", "action", "created_at" DESC, "id" DESC
), "reservations" AS (
  SELECT DISTINCT ON (r."gym_id", r."household_id") r."gym_id", r."household_id", r."id", r."after"->>'requestHash' AS "request_hash",
    r."occurred_at"
  FROM "creation_audits" r
  LEFT JOIN "newest" u ON u."gym_id" = r."gym_id" AND u."household_id" = r."household_id" AND u."action" = 'billing.customer.unlinked'
  WHERE r."action" = 'billing.customer.creation_reserved' AND (r."after"->>'unlinked') IS NOT DISTINCT FROM u."id"::text
  ORDER BY r."gym_id", r."household_id", r."created_at" DESC, r."id" DESC
)
INSERT INTO "stripe_customer_creations" ("id", "gym_id", "household_id", "generation_id", "reservation_id", "request_hash",
  "reserved_at", "attempt_id", "attempt_at", "released_attempt_id", "ambiguous_at", "ambiguous_reservation_id",
  "held_reservation_id", "last_reserved_at")
SELECT uuidv7(), homes."gym_id", homes."household_id", u."id", r."id", r."request_hash", r."occurred_at", attempt."id",
  attempt."occurred_at",
  CASE WHEN released."after"->>'attempt' = attempt."id"::text THEN attempt."id" END,
  ambiguous."occurred_at", (ambiguous."after"->>'reservation')::uuid,
  CASE WHEN EXISTS (SELECT 1 FROM "creation_audits" held WHERE held."gym_id" = homes."gym_id"
    AND held."household_id" = homes."household_id" AND held."action" = 'link_campaign.customer_match_held'
    AND held."after"->>'reservation' = r."id"::text) THEN r."id" END,
  reserved."occurred_at"
FROM (SELECT DISTINCT "gym_id", "household_id" FROM "creation_audits") homes
LEFT JOIN "newest" u ON u."gym_id" = homes."gym_id" AND u."household_id" = homes."household_id"
  AND u."action" = 'billing.customer.unlinked'
LEFT JOIN "reservations" r ON r."gym_id" = homes."gym_id" AND r."household_id" = homes."household_id"
LEFT JOIN "newest" retry ON retry."gym_id" = homes."gym_id" AND retry."household_id" = homes."household_id"
  AND retry."action" = 'billing.customer.creation_retried'
CROSS JOIN LATERAL (
  SELECT CASE WHEN retry."after"->>'reservation' = r."id"::text THEN retry."id" ELSE r."id" END AS "id",
    CASE WHEN retry."after"->>'reservation' = r."id"::text THEN retry."occurred_at" ELSE r."occurred_at" END AS "occurred_at"
) attempt
LEFT JOIN "newest" released ON released."gym_id" = homes."gym_id" AND released."household_id" = homes."household_id"
  AND released."action" = 'billing.customer.creation_released'
LEFT JOIN "newest" ambiguous ON ambiguous."gym_id" = homes."gym_id" AND ambiguous."household_id" = homes."household_id"
  AND ambiguous."action" = 'link_campaign.customer_match_ambiguous'
  AND (u."id" IS NULL OR (date_trunc('milliseconds', ambiguous."created_at"), ambiguous."id")
    > (date_trunc('milliseconds', u."created_at"), u."id"))
LEFT JOIN "newest" reserved ON reserved."gym_id" = homes."gym_id" AND reserved."household_id" = homes."household_id"
  AND reserved."action" = 'billing.customer.creation_reserved'
ON CONFLICT ("gym_id", "household_id") DO NOTHING;
