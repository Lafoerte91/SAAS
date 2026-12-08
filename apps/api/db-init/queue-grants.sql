-- Права роли приложения saas_app на схему очереди pg-boss (TASK-024, требование Т-11
-- docs/security/TASK-012.md). Приложение схему не создаёт и не меняет (apps/api/src/db/queue.ts:
-- migrate, createSchema, reindex выключены), только ставит и берёт задачи.
--
-- Порядок при развёртывании (после миграций apps/api, до запуска сервера):
--   1. Схему pgboss создаёт владелец saas_owner командой pg-boss из npm-пакета:
--        PGBOSS_DATABASE_URL=postgres://saas_owner:<пароль>@<хост>/<база> npx pg-boss migrate
--      (пароль только из окружения, в файлы не пишется).
--   2. Этот файл выполняет saas_owner (владелец схемы pgboss):
--        psql "<строка подключения saas_owner>" -f apps/api/db-init/queue-grants.sql
--   3. После обновления pg-boss повторить шаги 1 и 2: новые таблицы и функции получат права
--      и по ALTER DEFAULT PRIVILEGES ниже.
--
-- Проверено только на PGlite в тестах (там pg-boss работает суперпользователем). Проверка
-- на настоящем PostgreSQL ролью saas_app: TASK-026.

GRANT USAGE ON SCHEMA pgboss TO saas_app;

-- Задачи: поставить, взять, отметить выполненной или упавшей, удалить старые.
-- Очередь platform-updates без разбиения (partition): create_queue только вставляет строку
-- в pgboss.queue, таблиц не создаёт, поэтому прав на CREATE не нужно.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO saas_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO saas_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO saas_app;

-- Таблицы и функции, которые saas_owner создаст в этой схеме при следующих обновлениях pg-boss.
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner IN SCHEMA pgboss
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO saas_app;
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner IN SCHEMA pgboss
  GRANT USAGE, SELECT ON SEQUENCES TO saas_app;
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner IN SCHEMA pgboss
  GRANT EXECUTE ON FUNCTIONS TO saas_app;
