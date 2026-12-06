-- SPDX-License-Identifier: AGPL-3.0-only
-- A refund's release correction and a pack sale's ungranted credits lived only as audit rows. Each marker keeps the
-- time of its first audit row, as at run time, and only fills a field the sale or refund doesn't already have.
UPDATE "refunds" SET "release_corrected_at" = "first_audit"."occurred_at"
FROM (
  SELECT "gym_id", "target_id", min("occurred_at") AS "occurred_at"
  FROM "audit_events"
  WHERE "action" = 'billing.refund.release_corrected' AND "target_type" = 'refund'
  GROUP BY "gym_id", "target_id"
) AS "first_audit"
WHERE "refunds"."gym_id" = "first_audit"."gym_id" AND "refunds"."id" = "first_audit"."target_id"
  AND "refunds"."release_corrected_at" IS NULL;--> statement-breakpoint
UPDATE "class_pack_sales" SET "credits_not_granted_at" = "first_audit"."occurred_at"
FROM (
  SELECT "gym_id", "target_id", min("occurred_at") AS "occurred_at"
  FROM "audit_events"
  WHERE "action" = 'billing.credits.not_granted' AND "target_type" = 'class_pack_sale'
  GROUP BY "gym_id", "target_id"
) AS "first_audit"
WHERE "class_pack_sales"."gym_id" = "first_audit"."gym_id" AND "class_pack_sales"."id" = "first_audit"."target_id"
  AND "class_pack_sales"."credits_not_granted_at" IS NULL;
