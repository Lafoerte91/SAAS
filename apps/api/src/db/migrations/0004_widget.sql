-- Визиты, счётчики виджета и указатель ключа сайта (TASK-022). Файл создан drizzle-kit generate.
-- Руками изменено одно: уникальный ключ sites (account_id, id, site_key) создаётся раньше ссылки
-- site_keys_site_fk, которая на него опирается (drizzle-kit ставил его после, и миграция падала).
-- Права роли приложения, FORCE и заполнение site_keys для уже созданных сайтов: 0005_widget_grants.sql.
CREATE TABLE "site_keys" (
	"site_key" text PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"site_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "visits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"code" text NOT NULL,
	"client_id_ym" text,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_content" text,
	"utm_term" text,
	"yclid" text,
	"referrer" text,
	"landing_url" text,
	"page_url" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "visits_account_code_unique" UNIQUE("account_id","code"),
	CONSTRAINT "visits_code_check" CHECK ("visits"."code" ~ '^[A-Za-z0-9]{16}$'),
	CONSTRAINT "visits_platform_check" CHECK ("visits"."platform" in ('telegram', 'max'))
);
--> statement-breakpoint
ALTER TABLE "visits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "widget_stats_daily" (
	"account_id" uuid NOT NULL,
	"site_id" uuid NOT NULL,
	"date" date NOT NULL,
	"loads" integer DEFAULT 0 NOT NULL,
	"opens" integer DEFAULT 0 NOT NULL,
	"timer_shows" integer DEFAULT 0 NOT NULL,
	"exit_shows" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "widget_stats_daily_pk" PRIMARY KEY("account_id","site_id","date")
);
--> statement-breakpoint
ALTER TABLE "widget_stats_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_account_id_id_site_key_unique" UNIQUE("account_id","id","site_key");--> statement-breakpoint
ALTER TABLE "site_keys" ADD CONSTRAINT "site_keys_site_fk" FOREIGN KEY ("account_id","site_id","site_key") REFERENCES "public"."sites"("account_id","id","site_key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_site_fk" FOREIGN KEY ("account_id","site_id") REFERENCES "public"."sites"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "widget_stats_daily" ADD CONSTRAINT "widget_stats_daily_site_fk" FOREIGN KEY ("account_id","site_id") REFERENCES "public"."sites"("account_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "visits_account_isolation" ON "visits" AS PERMISSIVE FOR ALL TO "saas_app" USING ("visits"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("visits"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "widget_stats_daily_account_isolation" ON "widget_stats_daily" AS PERMISSIVE FOR ALL TO "saas_app" USING ("widget_stats_daily"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid) WITH CHECK ("widget_stats_daily"."account_id" = nullif(current_setting('app.account_id', true), '')::uuid);