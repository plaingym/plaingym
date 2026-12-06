-- SPDX-License-Identifier: AGPL-3.0-only
-- An invoice's payment intent history lived only as audit rows, each naming its intent in `after.paymentIntentId`. Each
-- row below takes the ID and time of the first audit it stands for. An audit naming no intent, or no invoice of its own
-- gym, is skipped, and a row already in the table keeps its values. The audit rows stay as history.
-- An intent that moved the invoice to processing, with the sequence the transition gave it.
INSERT INTO "invoice_payment_intents" ("id", "gym_id", "invoice_id", "payment_intent_id", "kind", "sequence", "recorded_at")
SELECT DISTINCT ON (a."gym_id", a."target_id", a."after" ->> 'paymentIntentId')
  a."id", a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', 'processing', (a."after" ->> 'sequence')::integer, a."occurred_at"
FROM "audit_events" a
JOIN "invoices" i ON i."gym_id" = a."gym_id" AND i."id" = a."target_id"
WHERE a."action" = 'billing.invoice.processing' AND a."target_type" = 'invoice'
  AND jsonb_typeof(a."after" -> 'paymentIntentId') = 'string' AND a."after" ->> 'sequence' ~ '^[1-9][0-9]{0,8}$'
ORDER BY a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', a."occurred_at", a."id"
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- An intent that began processing on a closed invoice, once per Stripe generation (null before any switch to live). Its
-- resolution names only the invoice and intent, so it resolves the intent in every generation.
INSERT INTO "invoice_payment_intents" ("id", "gym_id", "invoice_id", "payment_intent_id", "kind", "stripe_test_switch_id",
  "resolved_at", "resolved_code", "recorded_at")
SELECT DISTINCT ON (a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', a."after" ->> 'stripeTestSwitchId')
  a."id", a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', 'late', a."after" ->> 'stripeTestSwitchId',
  r."occurred_at", r."code", a."occurred_at"
FROM "audit_events" a
JOIN "invoices" i ON i."gym_id" = a."gym_id" AND i."id" = a."target_id"
LEFT JOIN (
  SELECT DISTINCT ON ("gym_id", "target_id", "after" ->> 'paymentIntentId')
    "gym_id", "target_id", "after" ->> 'paymentIntentId' AS "payment_intent_id", "after" ->> 'code' AS "code", "occurred_at"
  FROM "audit_events"
  WHERE "action" = 'billing.invoice.late_processing_resolved' AND "target_type" = 'invoice'
  ORDER BY "gym_id", "target_id", "after" ->> 'paymentIntentId', "occurred_at", "id"
) r ON r."gym_id" = a."gym_id" AND r."target_id" = a."target_id" AND r."payment_intent_id" = a."after" ->> 'paymentIntentId'
WHERE a."action" = 'billing.invoice.late_processing' AND a."target_type" = 'invoice'
  AND jsonb_typeof(a."after" -> 'paymentIntentId') = 'string'
ORDER BY a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', a."after" ->> 'stripeTestSwitchId', a."occurred_at", a."id"
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- A Checkout debit staff must review, once per reason.
INSERT INTO "invoice_payment_intents" ("id", "gym_id", "invoice_id", "payment_intent_id", "kind", "review_reason", "recorded_at")
SELECT DISTINCT ON (a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', a."after" ->> 'reason')
  a."id", a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', 'review', a."after" ->> 'reason', a."occurred_at"
FROM "audit_events" a
JOIN "invoices" i ON i."gym_id" = a."gym_id" AND i."id" = a."target_id"
WHERE a."action" = 'billing.runner.checkout_debit_unresolved' AND a."target_type" = 'invoice'
  AND jsonb_typeof(a."after" -> 'paymentIntentId') = 'string'
  AND a."after" ->> 'reason' IN ('customer_mismatch', 'pending', 'attempt_resolved')
ORDER BY a."gym_id", a."target_id", a."after" ->> 'paymentIntentId', a."after" ->> 'reason', a."occurred_at", a."id"
ON CONFLICT DO NOTHING;
