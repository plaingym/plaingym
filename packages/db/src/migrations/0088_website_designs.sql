-- SPDX-License-Identifier: AGPL-3.0-only
CREATE TABLE "website_designs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"gym_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"mode" text DEFAULT 'extend' NOT NULL,
	"css_key" text,
	"css_hash" text,
	"css_bytes" integer,
	"assets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"parts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "website_designs_gym_id_id_key" UNIQUE("gym_id","id"),
	CONSTRAINT "website_designs_gym_status_key" UNIQUE("gym_id","status"),
	CONSTRAINT "website_designs_status_check" CHECK ("website_designs"."status" in ('draft', 'published', 'previous')),
	CONSTRAINT "website_designs_mode_check" CHECK ("website_designs"."mode" in ('extend', 'replace')),
	CONSTRAINT "website_designs_css_check" CHECK (("website_designs"."css_key" is null) = ("website_designs"."css_hash" is null) and ("website_designs"."css_key" is null) = ("website_designs"."css_bytes" is null)
    and ("website_designs"."css_key" is null or "website_designs"."css_key" like "website_designs"."gym_id"::text || '/website/design/%')
    and ("website_designs"."css_bytes" is null or "website_designs"."css_bytes" between 0 and 204800)),
	CONSTRAINT "website_designs_css_hash_check" CHECK ("website_designs"."css_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "website_designs_assets_check" CHECK (jsonb_typeof("website_designs"."assets") = 'array' and jsonb_array_length("website_designs"."assets") <= 40),
	CONSTRAINT "website_designs_parts_check" CHECK (jsonb_typeof("website_designs"."parts") = 'object'),
	CONSTRAINT "website_designs_published_check" CHECK ("website_designs"."status" = 'draft' or "website_designs"."published_at" is not null),
	CONSTRAINT "website_designs_revision_check" CHECK ("website_designs"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "website_designs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "website_designs" ADD CONSTRAINT "website_designs_gym_id_gyms_id_fk" FOREIGN KEY ("gym_id") REFERENCES "public"."gyms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "website_designs_gym_policy" ON "website_designs" AS PERMISSIVE FOR ALL TO "app" USING ("website_designs"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid) WITH CHECK ("website_designs"."gym_id" = nullif(current_setting('app.gym_id', true), '')::uuid);