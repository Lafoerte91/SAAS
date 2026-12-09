-- Права роли приложения saas_app на схему очереди pg-boss (TASK-024, сужены в TASK-026;
-- требование Т-11 docs/security/TASK-012.md). Приложение схему не создаёт и не меняет
-- (apps/api/src/db/queue.ts, serverQueueBehavior: migrate, createSchema, reindex выключены),
-- только ставит и берёт задачи, ведёт расписание и учёт своих экземпляров.
--
-- Выполняет владелец схемы saas_owner командой migrate (apps/api/src/db/migrate.ts) после
-- миграций продукта и `pg-boss migrate`. Повторный запуск безопасен: сначала всё снимается,
-- потом выдаётся заново. Весь файл идёт одним запросом, PostgreSQL выполняет такой запрос
-- одной транзакцией: при сбое права остаются прежними.
--
-- Как подобран список (pg-boss 12.40.0, схема версии 48): тест apps/api/test/queue-grants.test.ts
-- ставит схему от saas_owner, выдаёт эти права и запускает pg-boss ролью saas_app с настройками
-- сервера (schedule: true, обслуживание включено): постановка и выполнение задач, повтор
-- упавшей, расписание, обслуживание, монитор, потоки, учёт экземпляров. Каждое право ниже
-- проверено снятием: без него тест падает с «permission denied». После обновления pg-boss
-- тест нужно прогнать снова: новой версии могут понадобиться другие права.

-- 1. Снять всё, что выдано раньше (в том числе широкие права прошлой версии этого файла:
--    все действия на все таблицы и права по умолчанию на будущие таблицы).
REVOKE ALL ON ALL TABLES IN SCHEMA pgboss FROM saas_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA pgboss FROM saas_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pgboss FROM saas_app;
-- Таблицы, которые saas_owner создаст при следующих обновлениях pg-boss, приложению закрыты,
-- пока их не откроет новая версия этого файла.
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner IN SCHEMA pgboss REVOKE ALL ON TABLES FROM saas_app;
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner IN SCHEMA pgboss REVOKE ALL ON SEQUENCES FROM saas_app;
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner IN SCHEMA pgboss REVOKE ALL ON FUNCTIONS FROM saas_app;

-- 2. Обращаться к объектам схемы. Без CREATE: создавать таблицы приложение не может.
GRANT USAGE ON SCHEMA pgboss TO saas_app;

-- version: проверка версии схемы при запуске (migrate: false) и отметки «кто из экземпляров
-- делает проход» (cron_on, flow_on, monitor_backoff_on). Строк не добавляет и не удаляет.
GRANT SELECT, UPDATE ON pgboss.version TO saas_app;

-- queue: очереди. INSERT: сервер при запуске вызывает createQueue (функция create_queue
-- выполняется с правами того, кто её вызвал). UPDATE: счётчики и отметки монитора.
-- DELETE не нужен: приложение очереди не удаляет.
GRANT SELECT, INSERT, UPDATE ON pgboss.queue TO saas_app;

-- schedule: расписание очистки (TASK-027). Повторная постановка при запуске заменяет строку
-- (INSERT ... ON CONFLICT DO UPDATE), проход расписания отмечает последнюю задачу.
-- DELETE не нужен: приложение расписание не снимает.
GRANT SELECT, INSERT, UPDATE ON pgboss.schedule TO saas_app;

-- instance: учёт работающих экземпляров pg-boss (запись при запуске, отметки «жив»,
-- удаление давно остановленных при обслуживании).
GRANT SELECT, INSERT, UPDATE, DELETE ON pgboss.instance TO saas_app;

-- job_dependency: связи задач в потоках. Потоков у приложения нет, но проход потоков
-- и обслуживание читают и чистят эту таблицу каждый раз.
GRANT SELECT, DELETE ON pgboss.job_dependency TO saas_app;

-- job: общая (разбитая на разделы) таблица задач. Через неё задачи ставятся и читаются;
-- удаление старых задач идёт прямо в разделе job_common, поэтому DELETE здесь не нужен.
GRANT SELECT, INSERT, UPDATE ON pgboss.job TO saas_app;
-- job_common: раздел для всех очередей без своего раздела (у приложения все такие).
GRANT SELECT, INSERT, UPDATE, DELETE ON pgboss.job_common TO saas_app;

-- Функции: текущее время очереди и создание очереди. Остальные (job_table_run, delete_queue
-- и др.) меняют таблицы и нужны только владельцу.
GRANT EXECUTE ON FUNCTION pgboss.job_now(), pgboss.create_queue(text, jsonb) TO saas_app;

-- Не выдано намеренно:
--   bam (фоновые перестройки после обновления схемы: их делает `pg-boss migrate` от владельца),
--   warning (persistWarnings выключен), queue_stats и её разделы (persistQueueStats выключен:
--   разделы создаются и удаляются каждый день, это может только владелец), subscription
--   (publish/subscribe приложение не использует).
