-- SPDX-License-Identifier: AGPL-3.0-only
-- A refund's provenance and once-only markers, and an invoice's first refund, lived only as audit rows. Each field is
-- filled from the audit rows naming its row in the same gym, and only while it is still empty.
-- The newest failure audit decides a release when it has the flag; an older failure without it takes its provenance
-- audit's. One with neither stays null, and the app looks it up once, as before.
UPDATE "refunds" SET "released_missing" = "known"."released_missing"
FROM (
  SELECT "gym_id", "target_id", coalesce(
    (array_agg("flag" ORDER BY "occurred_at" DESC, "id" DESC) FILTER (WHERE "action" <> 'billing.refund.provenance'))[1],
    (array_agg("flag" ORDER BY "occurred_at", "id") FILTER (WHERE "action" = 'billing.refund.provenance'))[1]
  ) AS "released_missing"
  FROM (
    SELECT "id", "gym_id", "target_id", "action", "occurred_at", CASE "after"->'releasedMissing'
      WHEN 'true'::jsonb THEN true WHEN 'false'::jsonb THEN false END AS "flag"
    FROM "audit_events"
    WHERE "target_type" = 'refund' AND ("action" = 'billing.refund.provenance'
      OR "action" IN ('billing.refund.recorded', 'billing.refund.reversed') AND "after"->>'status' = 'failed')
  ) AS "release_audit"
  GROUP BY "gym_id", "target_id"
) AS "known"
WHERE "refunds"."gym_id" = "known"."gym_id" AND "refunds"."id" = "known"."target_id"
  AND "known"."released_missing" IS NOT NULL AND "refunds"."released_missing" IS NULL;--> statement-breakpoint
UPDATE "refunds" SET
  "missing_found_at" = coalesce("refunds"."missing_found_at", "first_audit"."missing_found_at"),
  "missing_found_failed_at" = coalesce("refunds"."missing_found_failed_at", "first_audit"."missing_found_failed_at"),
  "missing_failed_before_found_at" = coalesce("refunds"."missing_failed_before_found_at", "first_audit"."missing_failed_before_found_at"),
  "reversed_at" = coalesce("refunds"."reversed_at", "first_audit"."reversed_at"),
  "staff_requested_at" = coalesce("refunds"."staff_requested_at", "first_audit"."staff_requested_at")
FROM (
  SELECT "gym_id", "target_id",
    min("occurred_at") FILTER (WHERE "action" = 'billing.refund.missing_found') AS "missing_found_at",
    min("occurred_at") FILTER (WHERE "action" = 'billing.refund.missing_found_failed') AS "missing_found_failed_at",
    min("occurred_at") FILTER (WHERE "action" = 'billing.refund.missing_failed_before_found') AS "missing_failed_before_found_at",
    min("occurred_at") FILTER (WHERE "action" = 'billing.refund.reversed') AS "reversed_at",
    min("occurred_at") FILTER (WHERE "action" = 'billing.refund.requested') AS "staff_requested_at"
  FROM "audit_events"
  WHERE "target_type" = 'refund' AND "action" IN ('billing.refund.missing_found', 'billing.refund.missing_found_failed',
    'billing.refund.missing_failed_before_found', 'billing.refund.reversed', 'billing.refund.requested')
  GROUP BY "gym_id", "target_id"
) AS "first_audit"
WHERE "refunds"."gym_id" = "first_audit"."gym_id" AND "refunds"."id" = "first_audit"."target_id";--> statement-breakpoint
-- An app reservation was first recorded pending with a JSON null processor ID; an external refund always had one. A
-- tagged row needs no flag.
UPDATE "refunds" SET "legacy_app_reservation" = true
WHERE "tagged_at" IS NULL AND NOT "legacy_app_reservation" AND EXISTS (
  SELECT 1 FROM "audit_events"
  WHERE "audit_events"."gym_id" = "refunds"."gym_id" AND "audit_events"."target_id" = "refunds"."id"
    AND "audit_events"."action" = 'billing.refund.recorded' AND "audit_events"."target_type" = 'refund'
    AND "audit_events"."after"->>'status' = 'pending' AND "audit_events"."after"->'processorId' = 'null'::jsonb
);--> statement-breakpoint
UPDATE "invoices" SET "first_refunded_at" = "first_audit"."occurred_at"
FROM (
  SELECT "gym_id", "target_id", min("occurred_at") AS "occurred_at"
  FROM "audit_events"
  WHERE "action" = 'billing.invoice.refunded' AND "target_type" = 'invoice'
  GROUP BY "gym_id", "target_id"
) AS "first_audit"
WHERE "invoices"."gym_id" = "first_audit"."gym_id" AND "invoices"."id" = "first_audit"."target_id"
  AND "invoices"."first_refunded_at" IS NULL;
