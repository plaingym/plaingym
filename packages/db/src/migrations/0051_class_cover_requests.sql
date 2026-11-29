-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "class_cover_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"session_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"note" text,
	"status" text DEFAULT 'open' NOT NULL,
	"covered_by" uuid,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "class_cover_requests_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "class_cover_requests_status_check" CHECK ("class_cover_requests"."status" in ('open', 'covered', 'withdrawn')),
	CONSTRAINT "class_cover_requests_state_check" CHECK (("class_cover_requests"."status" = 'open') = ("class_cover_requests"."resolved_at" is null) and ("class_cover_requests"."status" = 'covered') = ("class_cover_requests"."covered_by" is not null)),
	CONSTRAINT "class_cover_requests_note_check" CHECK (char_length("class_cover_requests"."note") <= 500)
);
--> statement-breakpoint
ALTER TABLE "class_cover_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "class_cover_requests" ADD CONSTRAINT "class_cover_requests_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_cover_requests" ADD CONSTRAINT "class_cover_requests_session_fk" FOREIGN KEY ("gym_id","session_id") REFERENCES "public"."class_sessions"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_cover_requests" ADD CONSTRAINT "class_cover_requests_requested_by_fk" FOREIGN KEY ("gym_id","requested_by") REFERENCES "public"."staff_profiles"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "class_cover_requests" ADD CONSTRAINT "class_cover_requests_covered_by_fk" FOREIGN KEY ("gym_id","covered_by") REFERENCES "public"."staff_profiles"("gym_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "class_cover_requests_open_key" ON "class_cover_requests" USING btree ("gym_id","session_id") WHERE "class_cover_requests"."status" = 'open';--> statement-breakpoint
CREATE INDEX "class_cover_requests_gym_session_idx" ON "class_cover_requests" USING btree ("gym_id","session_id");--> statement-breakpoint
CREATE POLICY "class_cover_requests_gym_policy" ON "class_cover_requests" AS PERMISSIVE FOR ALL TO "app" USING ("class_cover_requests"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("class_cover_requests"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);