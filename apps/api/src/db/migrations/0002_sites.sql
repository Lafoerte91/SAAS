-- Сайты и настройки виджета (TASK-021). Файл создан drizzle-kit generate, руками не менялся,
-- кроме этого комментария. Права роли приложения и FORCE: в 0003_sites_grants.sql.
CREATE TABLE "sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"site_key" text NOT NULL,
	"metrika_counter_id" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sites_site_key_unique" UNIQUE("site_key"),
	CONSTRAINT "sites_account_domain_unique" UNIQUE("account_id","domain"),
	CONSTRAINT "sites_account_id_id_unique" UNIQUE("account_id","id"),
	CONSTRAINT "sites_site_key_check" CHECK ("sites"."site_key" ~ '^[A-Za-z0-9]{24}$')
);
--> statement-breakpoint
ALTER TABLE "sites" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "widget_settings" (
	"site_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"settings" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "widget_settings_pk" PRIMARY KEY("account_id","site_id"),
	CONSTRAINT "widget_settings_settings_check" CHECK (jsonb_typeof("widget_settings"."settings") = 'object')
);
--> statement-breakpoint
ALTER TABLE "widget_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "widget_settings" ADD CONSTRAINT "widget_settings_site_fk" FOREIGN KEY ("account_id","site_id") REFERENCES "public"."sites"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "sites_account_isolation" ON "sites" AS PERMISSIVE FOR ALL TO "saas_app" USING ("sites"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("sites"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "widget_settings_account_isolation" ON "widget_settings" AS PERMISSIVE FOR ALL TO "saas_app" USING ("widget_settings"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("widget_settings"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);