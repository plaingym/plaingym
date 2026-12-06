-- SPDX-License-Identifier: AGPL-3.0-only
-- Earlier releases kept an unsaved bank method's state only as audit rows on its household, each naming the method
-- in `after.paymentMethodId`: its revocation (`unsaved_revoked`), its skip for missing digits
-- (`incomplete_bank_skipped`, with the skip's mandate and setup) and its completed collection
-- (`deferred_collection_completed`, with an outcome only when abandoned or unlinked). Each household and method gets
-- one row with the time of its first audit of each kind, under the ID of its first audit of any kind. A revocation
-- keeps its invoice only while that invoice is the household's; an audit naming no method or no household of its gym
-- is skipped, as the earlier reads never matched it. The audit rows stay as history.
WITH "found" AS (
  SELECT a."id", a."gym_id", a."target_id" AS "household_id", a."after" ->> 'paymentMethodId' AS "processor_id",
    a."action", a."after", a."occurred_at"
  FROM "audit_events" a
  JOIN "households" h ON h."gym_id" = a."gym_id" AND h."id" = a."target_id"
  WHERE a."target_type" = 'household'
    AND a."action" IN ('billing.payment_method.unsaved_revoked', 'billing.payment_method.incomplete_bank_skipped',
      'billing.payment_method.deferred_collection_completed')
    AND jsonb_typeof(a."after" -> 'paymentMethodId') = 'string'
), "firsts" AS (
  SELECT DISTINCT ON ("gym_id", "household_id", "processor_id", "action") *
  FROM "found"
  ORDER BY "gym_id", "household_id", "processor_id", "action", "occurred_at", "id"
), "methods" AS (
  SELECT "gym_id", "household_id", "processor_id", (array_agg("id" ORDER BY "occurred_at", "id"))[1] AS "id"
  FROM "found"
  GROUP BY "gym_id", "household_id", "processor_id"
)
INSERT INTO "unsaved_payment_methods" ("id", "gym_id", "household_id", "processor_id", "revoked_at", "revoked_invoice_id",
  "skipped_at", "skip_mandate_id", "skip_setup_id", "collection_completed_at", "collection_outcome")
SELECT m."id", m."gym_id", m."household_id", m."processor_id", r."occurred_at", i."id", s."occurred_at",
  CASE WHEN jsonb_typeof(s."after" -> 'mandateId') = 'string' THEN s."after" ->> 'mandateId' END,
  CASE WHEN jsonb_typeof(s."after" -> 'setupId') = 'string' THEN s."after" ->> 'setupId' END,
  c."occurred_at",
  CASE WHEN c."id" IS NULL THEN NULL
    WHEN c."after" ->> 'outcome' IN ('abandoned', 'unlinked') THEN c."after" ->> 'outcome' ELSE 'completed' END
FROM "methods" m
LEFT JOIN "firsts" r ON r."gym_id" = m."gym_id" AND r."household_id" = m."household_id"
  AND r."processor_id" = m."processor_id" AND r."action" = 'billing.payment_method.unsaved_revoked'
LEFT JOIN "invoices" i ON i."gym_id" = r."gym_id" AND i."household_id" = r."household_id"
  AND i."id"::text = r."after" ->> 'invoiceId'
LEFT JOIN "firsts" s ON s."gym_id" = m."gym_id" AND s."household_id" = m."household_id"
  AND s."processor_id" = m."processor_id" AND s."action" = 'billing.payment_method.incomplete_bank_skipped'
LEFT JOIN "firsts" c ON c."gym_id" = m."gym_id" AND c."household_id" = m."household_id"
  AND c."processor_id" = m."processor_id" AND c."action" = 'billing.payment_method.deferred_collection_completed';
