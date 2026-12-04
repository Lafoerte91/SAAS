-- Инициализация базы боевого сервера (TASK-014, требования Т-2 и Т-9 из docs/security/TASK-012.md).
-- Выполняется один раз суперпользователем на пустой базе, отдельно от миграций:
--   в Docker: скрипт init-roles.sh при первом запуске контейнера базы (docker-compose.yml);
--   в тестах: помощник apps/api/test/helpers/product-database.ts на базе PGlite.
-- Паролей в этом файле нет: их задаёт init-roles.sh из переменных окружения.

-- Владелец базы, схемы и таблиц. Им запускаются миграции. Не суперпользователь.
CREATE ROLE saas_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Роль, которой входит приложение. Не суперпользователь, не обходит RLS (NOBYPASSRLS),
-- не наследует права других ролей (NOINHERIT) и не состоит в saas_owner.
-- Почему так: даже при внедрении SQL роль не может обойти политики и менять таблицы.
CREATE ROLE saas_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;

-- База принадлежит saas_owner. Имя базы берётся из current_database(): в Docker это POSTGRES_DB,
-- в тестах своя база PGlite. format('%I') правильно экранирует имя базы.
-- От роли PUBLIC (все роли) отзываются права на базу, в том числе TEMP: временная таблица
-- в своём сеансе может подменить таблицу с тем же именем. Приложению остаётся только CONNECT.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I OWNER TO saas_owner', current_database());
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO saas_app', current_database());
END
$$;

-- Схема public принадлежит saas_owner. Приложению только USAGE (обращаться к объектам схемы),
-- без CREATE: создавать таблицы и функции оно не может.
ALTER SCHEMA public OWNER TO saas_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO saas_app;

-- Права по умолчанию на объекты, которые создаст saas_owner (миграциями):
-- - функции по умолчанию исполняет кто угодно (PUBLIC): отзываем, права на функцию выдаются явно;
-- - последовательности (serial, identity): приложению нужно брать из них номера для вставки.
-- Права на таблицы по умолчанию не выдаются: каждая таблица получает права своей миграцией,
-- поэтому новая таблица без явного GRANT закрыта для приложения, а не открыта целиком.
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE saas_owner IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO saas_app;
