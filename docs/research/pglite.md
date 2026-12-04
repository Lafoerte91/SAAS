# PGlite: PostgreSQL внутри тестов без Docker

Конспект для TASK-012 (решение В-15). Дата: 2026-11-30.

## Что это

PGlite это PostgreSQL, собранный в WebAssembly (WASM, формат программ, который исполняет сам Node.js) и упакованный в библиотеку для TypeScript. База запускается внутри процесса Node.js: не нужен ни отдельный сервер, ни Docker. Может жить только в памяти (исчезает после закрытия) или в папке на диске.

Обычный PostgreSQL на каждое соединение запускает отдельный процесс. WASM так не умеет, поэтому PGlite работает в «однопользовательском режиме» PostgreSQL (режим для начальной настройки и восстановления) со своим слоем ввода-вывода.

## Версии (проверено `npm view` 2026-11-30)

| Пакет | Версия | Для чего |
|---|---|---|
| `@electric-sql/pglite` | 0.5.17 (последняя 0.6.1) | база в тестах |
| `drizzle-orm` | 0.45.4 | работа с базой, есть драйвер `drizzle-orm/pglite` |
| `drizzle-kit` | 0.31.11 | создание файлов миграций |
| `pg-boss` | 12.40.0 | очередь, есть адаптер `fromPglite` |
| `@electric-sql/pglite-socket` | 0.3.1 | не ставился: не понадобился |

Версии PostgreSQL по CHANGELOG пакета: 0.5.0 «Upgrade to Postgres 18.3», 0.5.9 «upgrade to PostgreSQL 18.6», 0.5.17 «upgrade to PostgreSQL 18.7», 0.6.0 «PostgreSQL 19.0». Последняя версия с PostgreSQL 18.x: **0.5.17**.

Боевая база в `docker-compose.yml`: образ `postgres:18-alpine`. Решение главной сессии (2026-11-30): основные версии в тестах и на сервере совпадают, поэтому стоит PGlite **0.5.17** (точная версия). Ответ `select version()`: `PostgreSQL 18.7 (PGlite 0.5.17) on wasm32-unknown-emscripten, compiled by emcc ... 6.0.13 ..., 32-bit`. Сам pg-boss 12.40.0 гоняет свои тесты на `@electric-sql/pglite ^0.5.17` (его `devDependencies`), так что эта пара проверена и с его стороны.

Тест `apps/api/test/postgres-version.test.ts` сравнивает основную версию из `select version()` PGlite с версией в строке `image: postgres:<версия>` в `docker-compose.yml` и падает при расхождении (проверено: с `postgres:19-alpine` тест падает «expected 18 to be 19»). Обновлять обе стороны вместе: PGlite 0.6.x даёт PostgreSQL 19, ему нужен образ `postgres:19`.

Чтобы drizzle-orm не держал свою копию 0.6.1 (у него `@electric-sql/pglite` необязательная peer-зависимость `>=0.2.0`, npm при понижении оставил старую копию в корне), записи пакета из `package-lock.json` удалены и установлены заново: теперь одна копия 0.5.17 (`npm ls @electric-sql/pglite`: «deduped»).

## Ограничения из официальной документации

- **Одно соединение, один пользователь.** README: «PGlite is single user/connection». Все запросы идут по очереди через одно соединение. pg-boss об этом же: фоновые циклы и обработчики делят одно соединение, параллельности нет.
- **Транзакции.** `.transaction(callback)` открывает интерактивную транзакцию, коммит при успехе, откат при ошибке. Если ошибку поймали внутри без точки сохранения (`SAVEPOINT`), транзакция остаётся прерванной, `COMMIT` превращается в откат и `.transaction()` отклоняется с `TransactionAbortedError` (код `25P02`). Пока транзакция открыта, остальные запросы ждут.
- **Запросы.** `.query(sql, params)` выполняет одну команду с параметрами. Несколько команд через `;` в `.query()` дают ошибку `cannot insert multiple commands into a prepared statement` (проверено). Несколько команд без параметров: `.exec(sql)`.
- **Роли и права.** В новой базе одна роль `postgres`: суперпользователь, `rolbypassrls = true` (проверено запросом к `pg_roles`). Опция `username` у конструктора: «пользователь, от имени которого подключаться, права применяются от его имени». Роль должна уже существовать: `new PGlite({ username: 'nobody' })` на новой базе падает с `role "nobody" does not exist` (проверено). `CREATE ROLE`, `GRANT`, `SET ROLE`, `SET LOCAL ROLE` работают как в PostgreSQL (проверено, см. ниже).
- **LISTEN/NOTIFY.** Есть: `.listen(channel, callback)` и `.unlisten()`. Уведомления работают только внутри процесса. pg-boss: адаптер `fromPglite` подключает их сам.
- **Расширения.** Входят в пакет (папка `dist`): amcheck, auto_explain, bloom, btree_gin, btree_gist, citext, cube, dict_int, dict_xsyn, earthdistance, file_fdw, fuzzystrmatch, hstore, intarray, isn, lo, ltree, pageinspect, passwordcheck, pg_buffercache, pg_freespacemap, pg_logicalinspect, pg_overexplain, pg_plan_advice, pg_stash_advice, pg_stat_statements, pg_surgery, pg_trgm, pg_visibility, pg_walinspect, pgcrypto, seg, spi, tablefunc, tcn, tsm_system_rows, tsm_system_time, unaccent, uuid-ossp. Остальные (pgvector, PostGIS и др.) отдельными пакетами и подключаются опцией `extensions`. Проекту расширения пока не нужны: `gen_random_uuid()` встроен в PostgreSQL.
- **Статус.** В README бейдж «status: alpha». Переход между минорными версиями (0.5 → 0.6) может ломать формат папки с данными, переносить через `pg_dump` (документ «Upgrading»). Для баз в памяти это не важно.
- **Сокет-сервер** (`@electric-sql/pglite-socket`) даёт PGlite обычный сетевой порт для клиентов PostgreSQL. Документация предупреждает: несколько соединений через него идут через «мультиплексор», «не все случаи гарантированно работают». В проекте не нужен.

## Что проверено опытом (тесты в `apps/api/test/`)

| Что | Итог | Тест |
|---|---|---|
| Drizzle + PGlite: миграции из файлов drizzle-kit, вставка и выборка с параметрами | работает | `db-drizzle.test.ts`, `test-database.test.ts` |
| `INSERT ... ON CONFLICT DO NOTHING` по составному ключу `(source, bot_id, update_id)` | работает, повтор возвращает 0 строк; без `ON CONFLICT` ошибка `23505` | `db-drizzle.test.ts` |
| Row Level Security, политика читает `current_setting('app.account_id', true)` | работает под ролью без суперпользователя | `db-rls.test.ts` |
| `SET LOCAL ROLE` и `set_config(..., true)` кончаются вместе с транзакцией | да; после транзакции `current_user = postgres`, настройка равна пустой строке (не `NULL`) | `db-rls.test.ts` |
| `FORCE ROW LEVEL SECURITY` | действует на владельца-не-суперпользователя; суперпользователя не останавливает (как в PostgreSQL) | `db-rls.test.ts` |
| pg-boss с `backend: 'pglite'` и `fromPglite` | работает: запуск, задача, повторы, `failed` после `retryLimit`, постановка в откаченной транзакции не сохраняется | `queue-pgboss.test.ts` |
| Основная версия PostgreSQL PGlite равна образу в `docker-compose.yml` | 18 = 18 | `postgres-version.test.ts` |
| drizzle-kit: `pgPolicy`, `pgRole(...).existing()` | генерирует `ENABLE ROW LEVEL SECURITY` и `CREATE POLICY`; `GRANT` и `FORCE` не генерирует, нужны свои SQL-миграции (`drizzle-kit generate --custom`) | `test/db-probe/migrations/` |
| Неверное значение `app.account_id` (не UUID, SQL в значении, UUID с пробелами) | запрос падает с `22P02` (неверный текст для `uuid`), строк не отдаёт, в тексте ошибки только само значение настройки; пустая строка даёт «ничего не видно» без ошибки; UUID заглавными или в фигурных скобках PostgreSQL считает тем же UUID | `db-rls.test.ts` |
| Точки сохранения (`SAVEPOINT`, вложенные `tx.transaction`) | аккаунт и роль не сбрасываются; откат точки возвращает значения транзакции; после отката или ошибки транзакции следующий запрос без аккаунта не видит ничего | `db-rls.test.ts` |
| Уникальный ключ и невидимые чужие строки | **известное ограничение RLS**: конфликт с чужой строкой даёт `23505` (по ошибке видно, что значение у кого-то есть), с `ON CONFLICT DO NOTHING` вставка молча не проходит; ключ с `account_id` не конфликтует между аккаунтами | `db-rls.test.ts` |
| pg-boss: отложенный старт `startAfter` | задача в состоянии `created`, `fetch` до срока пустой, после срока выдаёт | `queue-pgboss.test.ts` |
| pg-boss: повтор с тем же `singletonKey` | в очереди с политикой `short` и при `singletonSeconds` второй `send` возвращает `null`, задача одна; в очереди `standard` один ключ без `singletonSeconds` повтор **не** отсекает (так по типам pg-boss, `QueuePolicy`) | `queue-pgboss.test.ts` |
| Помощник: миграция упала | ошибка доходит до теста, база закрыта | `test-database.test.ts` |

Все опыты выше сначала прошли на 0.6.1 (PostgreSQL 19.0), затем повторены на 0.5.17 (PostgreSQL 18.7): поведение то же, ни один тест не пришлось менять. Строки про неверное значение аккаунта, точки сохранения, уникальный ключ, `startAfter`, `singletonKey` и упавшую миграцию добавлены tester 2026-11-30 только на 0.5.17.

Выводы для схемы продукта из этих опытов: уникальные ключи на таблицах клиента строить с `account_id`; аккаунт в `set_config` класть только из сессии, после проверки схемой (неверная строка даёт ошибку `22P02`, то есть ответ 500, а не «ничего не видно»); где повтор задачи недопустим, задавать политику очереди или отсекать повтор своей таблицей (`ON CONFLICT`).

## Как обходят RLS суперпользователь и владелец

Документация PostgreSQL (раздел 5.9 Row Security Policies): «Superusers and roles with the BYPASSRLS attribute always bypass the row security system ... Table owners normally bypass row security as well, though a table owner can choose to be subject to row security with ALTER TABLE ... FORCE ROW LEVEL SECURITY». То есть суперпользователь и роли с `BYPASSRLS` обходят RLS всегда; владелец таблицы обходит, пока на таблице нет `FORCE ROW LEVEL SECURITY`.

- **В PGlite (тесты).** Единственная роль `postgres` суперпользователь. Миграции создают роль приложения без входа (`NOLOGIN NOSUPERUSER NOBYPASSRLS`) и дают ей `GRANT SELECT, INSERT, UPDATE, DELETE`. Каждый запрос «от имени приложения» в тесте идёт в транзакции: `SET LOCAL ROLE <роль приложения>`, затем `set_config('app.account_id', <id>, true)`. **Только для тестов** (`docs/security/TASK-012.md`, Н-2): из роли, включённой через `SET ROLE`, можно выйти командой `RESET ROLE` и снова стать суперпользователем. На сервере приложение входит ролью `saas_app` (LOGIN), `SET ROLE` в коде сервера нет (проверяет `apps/api/test/db-code-rules.test.ts`). С TASK-014 роли продукта `saas_owner` и `saas_app` создаёт файл `apps/api/db-init/roles.sql` (помощник тестов и Docker), а не миграция.
- **На боевом сервере.** Две роли: владелец таблиц (им запускаются миграции) и роль приложения с `LOGIN`, без `SUPERUSER`, без `BYPASSRLS`, не владелец таблиц. Приложение входит в базу только второй. На таблицах с данными клиента `FORCE ROW LEVEL SECURITY` (страховка на случай, если приложение по ошибке войдёт владельцем). Пользователь из `POSTGRES_USER` в `docker-compose.yml` суперпользователь, им приложение не ходит (отчёт `docs/security/TASK-008.md`, пункт 10).
- В политике `nullif(current_setting('app.account_id', true), '')::uuid`: без `nullif` пустая строка после прошлой транзакции дала бы ошибку приведения к `uuid` вместо «ничего не видно».

## Скорость (машина разработки, Windows, Node.js 22.16)

| Действие | 0.5.17 (PostgreSQL 18.7, стоит) | 0.6.1 (PostgreSQL 19.0, было) |
|---|---|---|
| `PGlite.create()` новая база в памяти | первая в процессе 3,1 с, следующие 1,9-2,0 с (в основном `initdb` внутри WASM) | первая 3,2-4,8 с, следующие 1,9-2,7 с |
| Миграции пробной схемы (3 файла) | 46-59 мс | первый раз около 0,9 с, затем 45-65 мс |
| `clone()` готовой базы | 0,50-0,61 с | 0,36-0,45 с (в 0.6.1 клон ускорили, см. CHANGELOG) |
| Запуск из образа `loadDataDir` (снимок `dumpDataDir`, 40,6 МБ) | 0,41-0,43 с | 0,35-0,42 с |
| `boss.start()` pg-boss на PGlite (создание его схемы) | не мерил отдельно, тест pg-boss зелёный | около 0,3 с |

При параллельном прогоне всех файлов процессор занят, и создание базы растягивается: две базы в одном `beforeAll` не уложились в 10 с по умолчанию, поэтому в `apps/api/vitest.config.ts` поставлен `hookTimeout: 30_000`.

## Что обязательно проверить на настоящем PostgreSQL перед запуском

Перенесено из TASK-012 (список developer) и дополнено пунктами отчёта reviewer. Пункт про версии закрыт: PGlite 0.5.17 это PostgreSQL 18.7, сервер `postgres:18-alpine`, расхождение ловит `postgres-version.test.ts`.

1. **Роли.** Приложение входит ролью с LOGIN, без SUPERUSER и BYPASSRLS, не владельцем таблиц; миграции идут ролью-владельцем; на каждой таблице с `account_id` есть `ENABLE` и `FORCE ROW LEVEL SECURITY` и политика. Проверить запросом к `pg_roles`, `pg_class.relrowsecurity/relforcerowsecurity`, `pg_policies`.
2. **Права по умолчанию.** `ALTER DEFAULT PRIVILEGES FOR ROLE <владелец>` выдаёт роли приложения права на новые таблицы **и последовательности** (иначе вставка в таблицу с `serial`/`identity` падает без прав на последовательность); у роли приложения нет `CREATE` на схему.
3. **Пул соединений.** В PGlite одно соединение, на сервере пул `pg`. `set_config(..., true)` и `SET LOCAL ROLE` только внутри транзакции, иначе настройка аккаунта останется на соединении и уйдёт к другому запросу. Тест: два параллельных запроса разных аккаунтов через пул. Если появится PgBouncer: только режим транзакций и только `set_config(..., true)` / `SET LOCAL`, сеансовые настройки и подготовленные запросы в нём ведут себя иначе.
4. **Число соединений.** `max_connections` сервера против размера пула приложения, пула pg-boss и запаса для миграций и администратора.
5. **Параллельность.** Гонки, блокировки, `ON CONFLICT` при одновременных вставках одного события, `SELECT ... FOR UPDATE SKIP LOCKED` в pg-boss при нескольких обработчиках. Взаимные блокировки (deadlock, код `40P01`) и таймауты (`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`): в PGlite всё идёт по очереди, такие ошибки там не проявятся.
6. **Драйвер.** В тестах драйвер Drizzle `drizzle-orm/pglite`, на сервере `node-postgres` (или другой): проверить, в каком виде приходят `bigint` (строкой или числом, режим `mode` в схеме), `timestamptz` (объект `Date`, часовой пояс), `numeric` (строкой), и вид ошибок (где лежит код `23505`, `42501`: в `error.cause` или в самой ошибке). Тесты, которые разбирают ошибку, повторить на боевом драйвере.
7. **pg-boss на сервере.** Подключение через пул (`connectionString`), права его роли на схему `pgboss` (схему создаёт владелец и выдаёт права роли приложения), LISTEN/NOTIFY через сеть, остановка при выключении сервера.
8. **Одна транзакция для события и задачи.** Постановка задачи в одной транзакции с записью в `platform_updates` через Drizzle на node-postgres (`fromDrizzle(tx, sql)`, официально поддерживается).
9. **Миграции.** drizzle-kit на пустой и на уже заполненной базе (в PGlite только на пустой); резервная копия и восстановление (ТЗ 12).
10. **Расширения.** В PGlite набор расширений свой (список выше). Каждое расширение, которое понадобится, проверить в образе `postgres:18-alpine` и в правах роли-владельца на `CREATE EXTENSION`.
11. **Обходы RLS.** Представления только с `security_invoker = true` (иначе представление читает таблицу правами своего владельца и обходит политику); функций `SECURITY DEFINER` нет. Утечка существования строки через ошибку `23505` при глобальном уникальном ключе (поведение зафиксировано тестом `db-rls.test.ts`): уникальные ключи таблиц клиента с `account_id`. Проверить запросом к `pg_views`/`pg_class.reloptions` и `pg_proc.prosecdef`.
12. **Скорость RLS и индексы.** Политика добавляет условие `account_id = ...` к каждому запросу: индексы на таблицах клиента начинаются с `account_id`; проверить `EXPLAIN` на реальных объёмах. PGlite 32-битный WASM, цифры скорости не переносятся.
13. **Часовые пояса и текст.** `timestamptz` (сервер в UTC), сортировка и сравнение русского текста (локаль базы в образе может отличаться от PGlite).

## Ссылки

- https://pglite.dev/docs/about
- https://pglite.dev/docs/api (опции `username`, `loadDataDir`, методы `transaction`, `listen`, `clone`, `close`)
- https://pglite.dev/docs/orm-support (Drizzle)
- https://pglite.dev/docs/pglite-socket
- https://pglite.dev/docs/upgrade
- https://github.com/electric-sql/pglite/blob/main/packages/pglite/CHANGELOG.md
- https://orm.drizzle.team/docs/connect-pglite
- https://github.com/timgit/pg-boss/blob/master/docs/database-backends.md (раздел «PGlite (embedded)»)
- https://github.com/timgit/pg-boss/blob/master/docs/api/adapters.md, `docs/api/testing.md`, `docs/api/constructor.md`
- https://www.postgresql.org/docs/current/ddl-rowsecurity.html
