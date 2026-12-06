-- SPDX-License-Identifier: AGPL-3.0-only
-- Reviewed SQL: fills household_stripe_customers and payment_method_imports from the audit rows that held this state
-- until now, so a test-to-live switch clears and keeps the same customers and cards after the upgrade. Audit rows stay
-- as history. Only audits naming a household or payment method that still exists in the same gym are copied.
-- A household's link to a customer comes from its earliest `billing.customer.linked` (created) or
-- `link_campaign.customer_matched` (matched) audit naming that customer; its adoption from its earliest
-- `billing.customer.adopted` audit naming it. An audit without a customer ID never named a link and is skipped.
INSERT INTO "household_stripe_customers" ("id", "gym_id", "household_id", "customer_id", "linked_at", "link_source")
SELECT DISTINCT ON (a."gym_id", a."target_id", a."after"->>'customerId')
  uuidv7(), a."gym_id", a."target_id", a."after"->>'customerId', a."occurred_at",
  CASE a."action" WHEN 'billing.customer.linked' THEN 'created' ELSE 'matched' END
FROM "audit_events" a
JOIN "households" h ON h."gym_id" = a."gym_id" AND h."id" = a."target_id"
WHERE a."action" IN ('billing.customer.linked', 'link_campaign.customer_matched') AND a."target_type" = 'household'
  AND a."after"->>'customerId' IS NOT NULL
ORDER BY a."gym_id", a."target_id", a."after"->>'customerId', a."occurred_at", a."id"
ON CONFLICT ("gym_id", "household_id", "customer_id") DO NOTHING;--> statement-breakpoint
INSERT INTO "household_stripe_customers" ("id", "gym_id", "household_id", "customer_id", "adopted_at")
SELECT uuidv7(), a."gym_id", a."target_id", a."after"->>'customerId', min(a."occurred_at")
FROM "audit_events" a
JOIN "households" h ON h."gym_id" = a."gym_id" AND h."id" = a."target_id"
WHERE a."action" = 'billing.customer.adopted' AND a."target_type" = 'household' AND a."after"->>'customerId' IS NOT NULL
GROUP BY a."gym_id", a."target_id", a."after"->>'customerId'
ON CONFLICT ("gym_id", "household_id", "customer_id")
  DO UPDATE SET "adopted_at" = EXCLUDED."adopted_at" WHERE "household_stripe_customers"."adopted_at" IS NULL;--> statement-breakpoint
-- A saved payment method the import wrote has a `payment_method.created` audit; one saved through Stripe has none.
INSERT INTO "payment_method_imports" ("id", "gym_id", "payment_method_id", "imported_at")
SELECT uuidv7(), a."gym_id", a."target_id", min(a."occurred_at")
FROM "audit_events" a
JOIN "payment_methods" p ON p."gym_id" = a."gym_id" AND p."id" = a."target_id"
WHERE a."action" = 'payment_method.created' AND a."target_type" = 'payment_method'
GROUP BY a."gym_id", a."target_id"
ON CONFLICT ("gym_id", "payment_method_id") DO NOTHING;
