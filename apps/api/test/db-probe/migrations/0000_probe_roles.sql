-- ПРОБНАЯ МИГРАЦИЯ TASK-012, только для тестов.
-- Роль приложения: без входа (NOLOGIN), не суперпользователь, без BYPASSRLS.
-- В PGlite один пользователь postgres (суперпользователь), поэтому тесты переключаются
-- на эту роль командой SET LOCAL ROLE внутри транзакции.
-- На боевом сервере приложение входит в базу отдельной ролью с LOGIN, а таблицы
-- принадлежат другой роли (той, что запускает миграции).
-- IF NOT EXISTS: роль общая для всего кластера, повторная миграция не должна падать.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'probe_app_user') THEN
    CREATE ROLE probe_app_user NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;
