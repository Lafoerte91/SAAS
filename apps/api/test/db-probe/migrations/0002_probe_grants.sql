-- ПРОБНАЯ МИГРАЦИЯ TASK-012, только для тестов.
-- drizzle-kit не создаёт GRANT и FORCE ROW LEVEL SECURITY, поэтому они в своей миграции.

-- Роль приложения получает только чтение и запись строк, без права менять таблицы.
GRANT SELECT, INSERT, UPDATE, DELETE ON "probe_notes" TO probe_app_user;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "probe_platform_updates" TO probe_app_user;--> statement-breakpoint

-- FORCE: политика действует и на владельца таблицы (если он не суперпользователь).
-- Почему так: если приложение по ошибке зайдёт в базу ролью владельца, оно всё равно
-- не увидит чужие строки. Суперпользователя FORCE не останавливает, им приложение не ходит.
ALTER TABLE "probe_notes" FORCE ROW LEVEL SECURITY;
