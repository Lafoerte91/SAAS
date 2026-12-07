-- Права роли приложения и FORCE ROW LEVEL SECURITY для сайтов и настроек виджета (TASK-021).
-- Почему отдельный файл: drizzle-kit не создаёт GRANT и FORCE (см. 0001_grants_and_force.sql).

-- FORCE: политика действует и на владельца таблиц saas_owner.
ALTER TABLE "sites" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "widget_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Сайты: UPDATE только домена и счётчика. Ключ сайта, аккаунт и номер не меняются никогда.
-- Время сигнала last_seen_at пишет TASK-022, права на него выдаст она.
GRANT SELECT, INSERT, DELETE ON "sites" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("domain", "metrika_counter_id") ON "sites" TO saas_app;--> statement-breakpoint

-- Настройки виджета: без DELETE, строка удаляется только каскадом вместе с сайтом.
GRANT SELECT, INSERT ON "widget_settings" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("settings", "updated_at") ON "widget_settings" TO saas_app;
