-- SPDX-License-Identifier: AGPL-3.0-only
-- Reviewed SQL: fills gym_stripe_states and invoice_dispute_records from the audit rows that held this state until now,
-- read as the app read them, so the Stripe write fence, the saved mode and test-mode disputes answer as before across
-- the upgrade. Audit rows stay as history, and running it again changes nothing.
-- gym_stripe_states: one row per gym with an `integrations.stripe_saved`, `setup.stripe_configured` or
-- `integrations.stripe_test_cleared` audit naming the gym itself; "newest" is by created_at, then ID.
-- * saved_mode: the newest save's `after.mode` when it is `test` or `live` (a setup skip saves none).
-- * last_saved_mode: the newest save's mode among the saves with one.
-- * switch_snapshot_id: the newest test-data clear, Payments save whose mode differs from its `before.mode`, or setup
--   save that had a `before.mode` and changed or removed it. Its reason is `stripe_test_cleared` for a clear or a save
--   that cleared test data, `stripe_removed` for a save whose `after.mode` is null, else `stripe_mode_changed`.
-- * test_switch_id, test_switched_at: the newest test-data clear and its time.
WITH "stripe_audits" AS (
  SELECT a."id", a."gym_id", a."action", a."before", a."after", a."created_at", a."occurred_at"
  FROM "audit_events" a
  WHERE a."target_type" = 'gym' AND a."target_id" = a."gym_id"
    AND a."action" IN ('integrations.stripe_saved', 'setup.stripe_configured', 'integrations.stripe_test_cleared')
), "saved" AS (
  SELECT DISTINCT ON ("gym_id") "gym_id", "after"->>'mode' AS "mode"
  FROM "stripe_audits" WHERE "action" <> 'integrations.stripe_test_cleared'
  ORDER BY "gym_id", "created_at" DESC, "id" DESC
), "last_saved" AS (
  SELECT DISTINCT ON ("gym_id") "gym_id", "after"->>'mode' AS "mode"
  FROM "stripe_audits" WHERE "action" <> 'integrations.stripe_test_cleared' AND "after"->>'mode' IN ('test', 'live')
  ORDER BY "gym_id", "created_at" DESC, "id" DESC
), "snapshot" AS (
  SELECT DISTINCT ON ("gym_id") "gym_id", "id",
    CASE WHEN "action" = 'integrations.stripe_test_cleared' OR "after"->'testDataCleared' = 'true'::jsonb THEN 'stripe_test_cleared'
      WHEN "after"->'mode' = 'null'::jsonb THEN 'stripe_removed' ELSE 'stripe_mode_changed' END AS "reason"
  FROM "stripe_audits"
  WHERE "action" = 'integrations.stripe_test_cleared'
    OR ("action" = 'integrations.stripe_saved' AND "before"->>'mode' <> "after"->>'mode')
    OR ("action" = 'setup.stripe_configured' AND "before"->>'mode' IS NOT NULL
      AND ("after"->>'mode' IS NULL OR "before"->>'mode' <> "after"->>'mode'))
  ORDER BY "gym_id", "created_at" DESC, "id" DESC
), "test_switch" AS (
  SELECT DISTINCT ON ("gym_id") "gym_id", "id", "occurred_at"
  FROM "stripe_audits" WHERE "action" = 'integrations.stripe_test_cleared'
  ORDER BY "gym_id", "created_at" DESC, "id" DESC
)
INSERT INTO "gym_stripe_states" ("id", "gym_id", "saved_mode", "last_saved_mode", "switch_snapshot_id",
  "switch_snapshot_reason", "test_switch_id", "test_switched_at")
SELECT uuidv7(), g."gym_id", CASE WHEN s."mode" IN ('test', 'live') THEN s."mode" END, l."mode", snap."id", snap."reason",
  t."id", t."occurred_at"
FROM (SELECT DISTINCT "gym_id" FROM "stripe_audits") g
LEFT JOIN "saved" s ON s."gym_id" = g."gym_id"
LEFT JOIN "last_saved" l ON l."gym_id" = g."gym_id"
LEFT JOIN "snapshot" snap ON snap."gym_id" = g."gym_id"
LEFT JOIN "test_switch" t ON t."gym_id" = g."gym_id"
ON CONFLICT ("gym_id") DO NOTHING;
--> statement-breakpoint
-- invoice_dispute_records: one row per invoice of the same gym and `after.disputeId` named by a
-- `billing.invoice.disputed` audit.
-- * payment_id: the `after.paymentId` of the newest such audit that a switch didn't write (null when it names none, or
--   no payment of the same gym has that ID).
-- * test_closed_at: the time of the audit a switch from test to live wrote when it closed the dispute
--   (`after.reason` is `stripe_test_cleared`), else null.
WITH "dispute_audits" AS (
  SELECT a."id", a."gym_id", i."id" AS "invoice_id", a."after"->>'disputeId' AS "dispute_id", a."after", a."created_at",
    a."occurred_at", a."after"->>'reason' IS NOT DISTINCT FROM 'stripe_test_cleared' AS "closed"
  FROM "audit_events" a
  JOIN "invoices" i ON i."gym_id" = a."gym_id" AND i."id" = a."target_id"
  WHERE a."action" = 'billing.invoice.disputed' AND a."target_type" = 'invoice' AND a."after"->>'disputeId' IS NOT NULL
), "recorded" AS (
  SELECT DISTINCT ON ("gym_id", "invoice_id", "dispute_id") "gym_id", "invoice_id", "dispute_id", "after"->>'paymentId' AS "payment_id"
  FROM "dispute_audits" WHERE NOT "closed"
  ORDER BY "gym_id", "invoice_id", "dispute_id", "created_at" DESC, "id" DESC
), "test_closed" AS (
  SELECT DISTINCT ON ("gym_id", "invoice_id", "dispute_id") "gym_id", "invoice_id", "dispute_id", "occurred_at"
  FROM "dispute_audits" WHERE "closed"
  ORDER BY "gym_id", "invoice_id", "dispute_id", "created_at", "id"
)
INSERT INTO "invoice_dispute_records" ("id", "gym_id", "invoice_id", "dispute_id", "payment_id", "test_closed_at")
SELECT uuidv7(), k."gym_id", k."invoice_id", k."dispute_id", p."id", c."occurred_at"
FROM (SELECT DISTINCT "gym_id", "invoice_id", "dispute_id" FROM "dispute_audits") k
LEFT JOIN "recorded" r ON r."gym_id" = k."gym_id" AND r."invoice_id" = k."invoice_id" AND r."dispute_id" = k."dispute_id"
LEFT JOIN "payments" p ON p."gym_id" = k."gym_id" AND p."id"::text = r."payment_id"
LEFT JOIN "test_closed" c ON c."gym_id" = k."gym_id" AND c."invoice_id" = k."invoice_id" AND c."dispute_id" = k."dispute_id"
ON CONFLICT ("gym_id", "invoice_id", "dispute_id") DO NOTHING;
