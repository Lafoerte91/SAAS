-- Права роли приложения, FORCE ROW LEVEL SECURITY и заполнение указателя ключей (TASK-022).
-- Почему отдельный файл: drizzle-kit не создаёт GRANT и FORCE (см. 0001_grants_and_force.sql).

-- FORCE: политика действует и на владельца таблиц saas_owner.
ALTER TABLE "visits" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "widget_stats_daily" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Время сигнала скрипта: только эта колонка сайта, и только UPDATE (остальное выдано в 0003).
GRANT UPDATE ("last_seen_at") ON "sites" TO saas_app;--> statement-breakpoint

-- Указатель «ключ сайта → аккаунт и сайт»: приложение строки только добавляет (вместе с сайтом).
-- Без UPDATE и DELETE: указатель удаляется только каскадом вместе с сайтом.
GRANT SELECT, INSERT ON "site_keys" TO saas_app;--> statement-breakpoint

-- Визиты: пока только создаются и читаются. Очистка истёкших и изменения: в своих задачах.
GRANT SELECT, INSERT ON "visits" TO saas_app;--> statement-breakpoint

-- Счётчики по дням: новая строка дня и прибавление. Сайт, аккаунт и дату строки не менять.
GRANT SELECT, INSERT ON "widget_stats_daily" TO saas_app;--> statement-breakpoint
GRANT UPDATE ("loads", "opens", "timer_shows", "exit_shows") ON "widget_stats_daily" TO saas_app;--> statement-breakpoint

-- Указатели для сайтов, созданных до этой миграции.
-- Почему FORCE снимается на время: миграцию выполняет владелец saas_owner, а под FORCE
-- без аккаунта он не видит ни одной строки sites. Без FORCE владелец таблицы политику обходит.
-- Всё внутри транзакции миграции: при ошибке FORCE не останется снятым.
ALTER TABLE "sites" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
INSERT INTO "site_keys" ("site_key", "account_id", "site_id")
  SELECT "site_key", "account_id", "id" FROM "sites"
  ON CONFLICT ("site_key") DO NOTHING;--> statement-breakpoint
ALTER TABLE "sites" FORCE ROW LEVEL SECURITY;
