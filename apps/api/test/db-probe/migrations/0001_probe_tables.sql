-- ПРОБНАЯ МИГРАЦИЯ TASK-012, только для тестов.
CREATE TABLE "probe_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"text" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "probe_notes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "probe_platform_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"bot_id" text NOT NULL,
	"update_id" bigint NOT NULL,
	"payload" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "probe_platform_updates_source_bot_update" UNIQUE("source","bot_id","update_id")
);
--> statement-breakpoint
CREATE POLICY "probe_notes_account_isolation" ON "probe_notes" AS PERMISSIVE FOR ALL TO "probe_app_user" USING ("probe_notes"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("probe_notes"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);