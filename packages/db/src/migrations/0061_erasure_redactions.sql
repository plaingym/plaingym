-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "erasure_billing_email_clears" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"erasure_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"cleared_at" timestamp with time zone,
	"no_match_at" timestamp with time zone,
	"skipped_at" timestamp with time zone,
	"missing_at" timestamp with time zone,
	"abandoned_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"resets" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "erasure_billing_email_clears_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "erasure_billing_email_clears_erasure_key" UNIQUE("gym_id","erasure_id"),
	CONSTRAINT "erasure_billing_email_clears_resets_check" CHECK ("erasure_billing_email_clears"."resets" >= 0)
);
--> statement-breakpoint
ALTER TABLE "erasure_billing_email_clears" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "erasure_customer_redactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"household_id" uuid NOT NULL,
	"stripe_customer_id" text,
	"redacted_at" timestamp with time zone,
	"link_ended_at" timestamp with time zone,
	CONSTRAINT "erasure_customer_redactions_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "erasure_customer_redactions_customer_check" CHECK ("erasure_customer_redactions"."stripe_customer_id" ~ '^cus_[A-Za-z0-9_]+$'),
	CONSTRAINT "erasure_customer_redactions_kept_check" CHECK ("erasure_customer_redactions"."stripe_customer_id" is not null or "erasure_customer_redactions"."redacted_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "erasure_customer_redactions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "erasure_redaction_jobs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"erasure_id" uuid NOT NULL,
	"job_key" text NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_reason" text,
	"released_by" uuid,
	"resets" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "erasure_redaction_jobs_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "erasure_redaction_jobs_ended_reason_check" CHECK ("erasure_redaction_jobs"."ended_reason" in ('linked', 'missing_job', 'abandoned')),
	CONSTRAINT "erasure_redaction_jobs_ended_check" CHECK (("erasure_redaction_jobs"."ended_at" is null) = ("erasure_redaction_jobs"."ended_reason" is null)),
	CONSTRAINT "erasure_redaction_jobs_resets_check" CHECK ("erasure_redaction_jobs"."resets" >= 0)
);
--> statement-breakpoint
ALTER TABLE "erasure_redaction_jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "erasure_billing_email_clears" ADD CONSTRAINT "erasure_billing_email_clears_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erasure_customer_redactions" ADD CONSTRAINT "erasure_customer_redactions_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erasure_redaction_jobs" ADD CONSTRAINT "erasure_redaction_jobs_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "erasure_redaction_jobs" ADD CONSTRAINT "erasure_redaction_jobs_erasure_fk" FOREIGN KEY ("gym_id","erasure_id") REFERENCES "public"."erasure_customer_redactions"("gym_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "erasure_customer_redactions_customer_idx" ON "erasure_customer_redactions" USING btree ("gym_id","stripe_customer_id");--> statement-breakpoint
CREATE INDEX "erasure_customer_redactions_household_idx" ON "erasure_customer_redactions" USING btree ("gym_id","household_id");--> statement-breakpoint
CREATE INDEX "erasure_customer_redactions_due_idx" ON "erasure_customer_redactions" USING btree ("gym_id","created_at","id");--> statement-breakpoint
CREATE INDEX "erasure_redaction_jobs_erasure_idx" ON "erasure_redaction_jobs" USING btree ("gym_id","erasure_id");--> statement-breakpoint
CREATE POLICY "erasure_billing_email_clears_gym_policy" ON "erasure_billing_email_clears" AS PERMISSIVE FOR ALL TO "app" USING ("erasure_billing_email_clears"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("erasure_billing_email_clears"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "erasure_customer_redactions_gym_policy" ON "erasure_customer_redactions" AS PERMISSIVE FOR ALL TO "app" USING ("erasure_customer_redactions"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("erasure_customer_redactions"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "erasure_redaction_jobs_gym_policy" ON "erasure_redaction_jobs" AS PERMISSIVE FOR ALL TO "app" USING ("erasure_redaction_jobs"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("erasure_redaction_jobs"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);--> statement-breakpoint
-- Backfill from the audit rows the erasure cleanup read before. Every erasure that cleared a Stripe customer, with the
-- time a redaction of that customer succeeded at or after it, and the time the household's link moved on after it (a
-- later erasure or an unlink). An erasure a marker from before markers named their erasure covers (one for its customer
-- at or after it) was handled for good and needs no row.
INSERT INTO "erasure_customer_redactions" ("id", "gym_id", "created_at", "household_id", "stripe_customer_id", "redacted_at", "link_ended_at")
SELECT "erased"."id", "erased"."gym_id", "erased"."created_at", "erased"."target_id", "erased"."before"->>'stripeCustomerId',
  (SELECT min("redacted"."created_at") FROM "audit_events" "redacted" WHERE "redacted"."gym_id" = "erased"."gym_id"
    AND "redacted"."action" = 'members.erasure.customer_redacted'
    AND "redacted"."after"->>'stripeCustomerId' = "erased"."before"->>'stripeCustomerId' AND "redacted"."created_at" >= "erased"."created_at"),
  (SELECT min("moved"."created_at") FROM "audit_events" "moved" WHERE "moved"."gym_id" = "erased"."gym_id"
    AND "moved"."action" IN ('household.anonymized', 'billing.customer.unlinked') AND "moved"."target_type" = 'household'
    AND "moved"."target_id" = "erased"."target_id" AND ("moved"."created_at", "moved"."id") > ("erased"."created_at", "erased"."id"))
FROM "audit_events" "erased"
WHERE "erased"."action" = 'household.anonymized' AND "erased"."before"->>'stripeCustomerId' ~ '^cus_[A-Za-z0-9_]+$'
  AND NOT EXISTS (SELECT 1 FROM "audit_events" "legacy" WHERE "legacy"."gym_id" = "erased"."gym_id"
    AND "legacy"."action" = 'members.erasure.redaction_queued' AND "legacy"."after"->>'erasure' IS NULL
    AND "legacy"."after"->>'stripeCustomerId' = "erased"."before"->>'stripeCustomerId' AND "legacy"."created_at" >= "erased"."created_at");--> statement-breakpoint
-- Each redaction job the daily check queued for one of those erasures (its marker names the erasure), with its key, how
-- it ended (a linked skip or a missing job on the marker, its abandonment, or a linked skip of the customer on the gym at
-- or after the marker), the newest linked skip that released it, and its resets.
INSERT INTO "erasure_redaction_jobs" ("id", "gym_id", "created_at", "erasure_id", "job_key", "ended_at", "ended_reason", "released_by", "resets")
SELECT "marker"."id", "marker"."gym_id", "marker"."created_at", "erasure"."id",
  coalesce("marker"."after"->>'key', 'redact-earlier:' || ("marker"."after"->>'erasure')),
  "ended"."created_at", "ended"."reason", "released"."id",
  (SELECT count(*) FROM "audit_events" "reset" WHERE "reset"."gym_id" = "marker"."gym_id"
    AND "reset"."action" = 'members.erasure.customer_redaction_reset' AND "reset"."target_id" = "marker"."id")
FROM "audit_events" "marker"
JOIN "erasure_customer_redactions" "erasure" ON "erasure"."gym_id" = "marker"."gym_id" AND "erasure"."id"::text = "marker"."after"->>'erasure'
LEFT JOIN LATERAL (SELECT "own"."created_at",
    CASE WHEN "own"."action" = 'members.erasure.customer_redaction_abandoned' THEN 'abandoned'
      WHEN "own"."target_id" = "marker"."id" AND "own"."after"->>'reason' = 'missing_job' THEN 'missing_job' ELSE 'linked' END AS "reason"
  FROM "audit_events" "own" WHERE "own"."gym_id" = "marker"."gym_id" AND (
    ("own"."action" IN ('members.erasure.customer_redaction_abandoned', 'members.erasure.customer_redaction_skipped') AND "own"."target_id" = "marker"."id")
    OR ("own"."action" = 'members.erasure.customer_redaction_skipped' AND "own"."target_type" = 'gym' AND "own"."after"->>'reason' = 'linked'
      AND "own"."after"->>'stripeCustomerId' = "erasure"."stripe_customer_id" AND "own"."created_at" >= "marker"."created_at"))
  ORDER BY "own"."created_at", "own"."id" LIMIT 1) "ended" ON true
LEFT JOIN LATERAL (SELECT "own"."id" FROM "audit_events" "own" WHERE "own"."gym_id" = "marker"."gym_id"
    AND "own"."action" = 'members.erasure.customer_redaction_skipped' AND "own"."after"->>'reason' = 'linked'
    AND ("own"."target_id" = "marker"."id" OR ("own"."target_type" = 'gym' AND "own"."after"->>'stripeCustomerId' = "erasure"."stripe_customer_id"
      AND "own"."created_at" >= "marker"."created_at"))
  ORDER BY "own"."id" DESC LIMIT 1) "released" ON true
WHERE "marker"."action" = 'members.erasure.redaction_queued' AND "marker"."after"->>'erasure' ~ '^[a-f0-9-]{36}$';--> statement-breakpoint
-- Each billing email clear an erasure queued, with the outcomes recorded for it on the household, its abandonment, its
-- resets, and the first revocation of one of the household's methods that names the erasure.
INSERT INTO "erasure_billing_email_clears" ("id", "gym_id", "created_at", "erasure_id", "household_id", "cleared_at", "no_match_at",
  "skipped_at", "missing_at", "abandoned_at", "retired_at", "resets")
SELECT DISTINCT ON ("queued"."gym_id", "queued"."after"->>'erasure') "queued"."id", "queued"."gym_id", "queued"."created_at",
  ("queued"."after"->>'erasure')::uuid, "queued"."target_id",
  (SELECT min("outcome"."created_at") FROM "audit_events" "outcome" WHERE "outcome"."gym_id" = "queued"."gym_id" AND "outcome"."target_id" = "queued"."target_id"
    AND "outcome"."action" = 'members.erasure.billing_email_cleared' AND "outcome"."after"->>'erasure' = "queued"."after"->>'erasure'),
  (SELECT min("outcome"."created_at") FROM "audit_events" "outcome" WHERE "outcome"."gym_id" = "queued"."gym_id" AND "outcome"."target_id" = "queued"."target_id"
    AND "outcome"."action" = 'members.erasure.billing_email_no_match' AND "outcome"."after"->>'erasure' = "queued"."after"->>'erasure'),
  (SELECT min("outcome"."created_at") FROM "audit_events" "outcome" WHERE "outcome"."gym_id" = "queued"."gym_id" AND "outcome"."target_id" = "queued"."target_id"
    AND "outcome"."action" = 'members.erasure.billing_email_skipped_linked' AND "outcome"."after"->>'erasure' = "queued"."after"->>'erasure'),
  (SELECT min("outcome"."created_at") FROM "audit_events" "outcome" WHERE "outcome"."gym_id" = "queued"."gym_id" AND "outcome"."target_id" = "queued"."target_id"
    AND "outcome"."action" = 'members.erasure.billing_email_job_missing' AND "outcome"."after"->>'erasure' = "queued"."after"->>'erasure'),
  (SELECT min("ended"."created_at") FROM "audit_events" "ended" WHERE "ended"."gym_id" = "queued"."gym_id"
    AND "ended"."action" = 'members.erasure.billing_email_abandoned' AND "ended"."target_id" = "queued"."id"),
  (SELECT min("revoked"."created_at") FROM "audit_events" "revoked" WHERE "revoked"."gym_id" = "queued"."gym_id"
    AND "revoked"."action" = 'billing.card.revoked' AND "revoked"."target_type" = 'payment_method'
    AND "revoked"."after"->>'reason' = 'notice_email_erased' AND "revoked"."after"->>'erasure' = "queued"."after"->>'erasure'
    AND "revoked"."target_id" IN (SELECT "method"."id" FROM "payment_methods" "method" WHERE "method"."gym_id" = "queued"."gym_id"
      AND "method"."household_id" = "queued"."target_id")),
  (SELECT count(*) FROM "audit_events" "reset" WHERE "reset"."gym_id" = "queued"."gym_id"
    AND "reset"."action" = 'members.erasure.billing_email_reset' AND "reset"."target_id" = "queued"."id")
FROM "audit_events" "queued"
WHERE "queued"."action" = 'members.erasure.billing_email_queued'
  AND "queued"."after"->>'erasure' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
ORDER BY "queued"."gym_id", "queued"."after"->>'erasure', "queued"."created_at", "queued"."id";