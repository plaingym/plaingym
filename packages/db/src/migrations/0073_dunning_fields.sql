-- SPDX-License-Identifier: AGPL-3.0-only
-- An invoice's dunning schedule and stop, an attempt's reservation and a duplicate payment's refund reservation lived
-- only as audit rows. Each field is filled from the first such audit row naming its row in the same gym, and only while
-- it is still empty. A start without saved retry days keeps null days, which the app reads as [3, 7]; an empty list
-- stays empty.
UPDATE "invoices" SET "dunning_started_at" = "first_audit"."occurred_at", "dunning_retry_days" = "first_audit"."retry_days"
FROM (
  SELECT DISTINCT ON ("gym_id", "target_id") "gym_id", "target_id", "occurred_at",
    CASE WHEN jsonb_typeof("after"->'retryDays') = 'array' THEN "after"->'retryDays' END AS "retry_days"
  FROM "audit_events"
  WHERE "action" = 'billing.invoice.dunning_started' AND "target_type" = 'invoice'
  ORDER BY "gym_id", "target_id", "occurred_at", "id"
) AS "first_audit"
WHERE "invoices"."gym_id" = "first_audit"."gym_id" AND "invoices"."id" = "first_audit"."target_id"
  AND "invoices"."dunning_started_at" IS NULL;--> statement-breakpoint
UPDATE "invoices" SET "retries_stopped_at" = "first_audit"."occurred_at"
FROM (
  SELECT "gym_id", "target_id", min("occurred_at") AS "occurred_at"
  FROM "audit_events"
  WHERE "action" = 'billing.invoice.retries_stopped' AND "target_type" = 'invoice'
  GROUP BY "gym_id", "target_id"
) AS "first_audit"
WHERE "invoices"."gym_id" = "first_audit"."gym_id" AND "invoices"."id" = "first_audit"."target_id"
  AND "invoices"."retries_stopped_at" IS NULL;--> statement-breakpoint
-- Only a retry names its job.
UPDATE "payment_attempts" SET "reserved_mode" = "first_audit"."mode",
  "reserved_job_id" = CASE WHEN "first_audit"."mode" = 'retry'
    AND "first_audit"."job_id" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN "first_audit"."job_id"::uuid END
FROM (
  SELECT DISTINCT ON ("gym_id", "target_id") "gym_id", "target_id", "after"->>'mode' AS "mode", "after"->>'jobId' AS "job_id"
  FROM "audit_events"
  WHERE "action" = 'billing.runner.reserved' AND "target_type" = 'payment_attempt'
  ORDER BY "gym_id", "target_id", "occurred_at", "id"
) AS "first_audit"
WHERE "payment_attempts"."gym_id" = "first_audit"."gym_id" AND "payment_attempts"."id" = "first_audit"."target_id"
  AND "first_audit"."mode" IN ('automatic', 'retry', 'staff') AND "payment_attempts"."reserved_mode" IS NULL;--> statement-breakpoint
UPDATE "refunds" SET "duplicate_reserved_at" = "first_audit"."occurred_at"
FROM (
  SELECT "gym_id", "target_id", min("occurred_at") AS "occurred_at"
  FROM "audit_events"
  WHERE "action" = 'billing.refund.duplicate_reserved' AND "target_type" = 'refund'
  GROUP BY "gym_id", "target_id"
) AS "first_audit"
WHERE "refunds"."gym_id" = "first_audit"."gym_id" AND "refunds"."id" = "first_audit"."target_id"
  AND "refunds"."duplicate_reserved_at" IS NULL;
