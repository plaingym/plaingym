-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "audit_catchup_marks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"step" text NOT NULL,
	"read_created_at" timestamp with time zone NOT NULL,
	"read_id" uuid NOT NULL,
	CONSTRAINT "audit_catchup_marks_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "audit_catchup_marks_step_key" UNIQUE("gym_id","step")
);
--> statement-breakpoint
ALTER TABLE "audit_catchup_marks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "audit_catchup_marks" ADD CONSTRAINT "audit_catchup_marks_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_gym_created_idx" ON "audit_events" USING btree ("gym_id","created_at","id");--> statement-breakpoint
CREATE POLICY "audit_catchup_marks_gym_policy" ON "audit_catchup_marks" AS PERMISSIVE FOR ALL TO "app" USING ("audit_catchup_marks"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("audit_catchup_marks"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);