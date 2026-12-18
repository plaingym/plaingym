-- SPDX-License-Identifier: AGPL-3.0-only
-- Reasons already in audit rows aren't copied here: audit rows are history only.
ALTER TABLE "member_ranks" ADD COLUMN "credential_override_reason" text;--> statement-breakpoint
ALTER TABLE "attendances" ADD COLUMN "credential_override_reason" text;--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable credential_override_reason column; earlier releases omit it on insert (leaving it null) and ignore it on read.
ALTER TABLE "member_ranks" ADD CONSTRAINT "member_ranks_credential_override_reason_check" CHECK (char_length("member_ranks"."credential_override_reason") between 1 and 500);--> statement-breakpoint
-- rollback-reviewed: Checks only the new nullable credential_override_reason column; earlier releases omit it on insert (leaving it null) and ignore it on read.
ALTER TABLE "attendances" ADD CONSTRAINT "attendances_credential_override_reason_check" CHECK (char_length("attendances"."credential_override_reason") between 1 and 500);
