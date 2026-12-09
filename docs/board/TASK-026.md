# TASK-026. Деплой: Docker-образ, сервер, HTTPS, роли базы, первый админ, проверка на настоящем PostgreSQL

- Статус: review
- Исполнитель: developer (часть А), затем developer + user (часть Б: сервер)
- Этап: 1
- Раздел ТЗ: 4, 11, 14.1, 15
- Зависит от: TASK-025, TASK-027

## Цель

Выложить первую версию на сервер: один домен с HTTPS, за ним сервер приложения (API, скрипт виджета, вебхуки) и собранный кабинет, база PostgreSQL с ролями `saas_owner`/`saas_app`, очередь pg-boss, первый пользователь. Задача из двух частей.

**Часть А (сейчас, без сервера):** всё, что пишется и проверяется в репозитории. На машине разработки нет Docker и PostgreSQL, поэтому файлы образа и compose проверяются только статически, а их запуск — в части Б.

**Часть Б (когда владелец даст VPS и домен):** запуск по инструкции на сервере, проверки на настоящем PostgreSQL, живая проверка бота и виджета, список приёмки ТЗ 15 для первой версии. Критерии части Б дописываются перед её началом.

## Критерии приёмки, часть А

Запуск в бою:
- [ ] Боевой запуск сервера без `tsx watch`: команда `npm run start --workspace @saas/api` (сборка TypeScript в JavaScript или запуск через Node с поддержкой TypeScript — выбрать надёжное для Node 22, записать). `NODE_ENV=production`. Корректное завершение по `SIGTERM` (закрыть HTTP, очередь, пул базы) — проверить, есть ли уже; тест.
- [ ] Миграции отдельной командой от роли `saas_owner` (`npm run migrate --workspace @saas/api` или скрипт): применяет миграции Drizzle одной транзакцией на миграцию (из security TASK-022: сбой посередине 0005 не должен оставить `sites` без FORCE — проверить, как применяет drizzle, записать), затем схема pg-boss (`pg-boss migrate` или эквивалент из установленной версии) и права `saas_app` на схему `pgboss` из `apps/api/db-init/queue-grants.sql`, **суженные до нужного** (security TASK-024, заметка 4): перечислить, какие таблицы и действия нужны приложению при `schedule: true`, обосновать по коду установленной версии pg-boss. Приложение при старте миграций не выполняет и работает только ролью `saas_app`.
- [ ] Первый пользователь: команда командной строки (например `npm run create-user --workspace @saas/api -- --email ...`) создаёт подтверждённого пользователя с аккаунтом; пароль читается из стандартного ввода или переменной окружения, не из аргументов; пароль не пишется в журнал. Нужна, пока не подключён сервис писем (В-7): без него регистрация через сайт не завершится. Тест на PGlite.
- [ ] Раздача кабинета: сервер приложения или обратный прокси отдаёт `apps/cabinet/dist` (выбрать одно, записать): `index.html` для всех путей кабинета, `Cache-Control: no-cache` у `index.html`, долгий кеш у файлов с хешем в имени; заголовки: `Referrer-Policy: no-referrer` (TASK-020), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` или `frame-ancestors 'none'`, `Strict-Transport-Security`, `Content-Security-Policy` для кабинета (только свои ресурсы, без inline-скриптов; проверить, что сборка Vite ему соответствует). Адреса `/api/widget*` и скрипт виджета этими заголовками не ломаются (скрипт грузится на чужих сайтах).
- [ ] Проверка настроек при запуске в `production`: обязательны `DATABASE_URL`, `CABINET_URL` (https), `CABINET_ORIGINS`, `PUBLIC_URL` (https), `BOT_TOKEN_ENCRYPTION_KEY`, `TRUST_PROXY`; `DEV_LETTERS` не действует (уже так — тест есть); понятная ошибка, если чего-то нет. `.env.example` и новый `.env.production.example` без значений, с комментариями.
- [ ] `TRUST_PROXY`: за обратным прокси сервер берёт IP клиента из заголовка прокси (иначе все пределы частоты общие на один IP) — проверить по документации Fastify установленной версии, тест.

Файлы выкладки (проверяются статически, запуск в части Б):
- [ ] `Dockerfile` (многоэтапный: установка зависимостей `npm ci`, сборка кабинета и виджета, итоговый образ без dev-зависимостей, пользователь не root, `HEALTHCHECK` по `/health`), `.dockerignore` (без `.env`, `node_modules`, тестов).
- [ ] `docker-compose.prod.yml`: `db` (PostgreSQL 18, том, порт наружу не открыт, роли из `db-init`), `migrate` (одноразовый, роль `saas_owner`), `app` (роль `saas_app`, зависит от успешного `migrate`), обратный прокси с автоматическим HTTPS (Caddy — проще всего; обосновать) — единственный, кто слушает 80/443; пределы частоты и размера тела на прокси как второй рубеж; кеш `/api/widget.js` (TASK-023). Секреты только из `.env` на сервере.
- [ ] `docs/deploy.md` — пошаговая инструкция для владельца-менеджера: что заказать (VPS: Ubuntu 24.04, 2 ГБ памяти), запись DNS, установка Docker, копирование проекта, заполнение `.env` (как создать каждый секрет командой), первый запуск, создание первого пользователя, проверка (`/health`, вход в кабинет), обновление версии, резервная копия базы (`pg_dump` по расписанию, куда складывать) и восстановление, просмотр журналов, что делать при сбое. Отдельный раздел «Никогда не менять `BOT_TOKEN_ENCRYPTION_KEY`» и хранение копии `.env`.
- [ ] Список проверок части Б в `docs/deploy.md` или в этой задаче: всё, что прошлые задачи перенесли «проверить на настоящем PostgreSQL / вживую» (собрать из `docs/board/README.md`, раздел переносов, пункты «026»).

Проверки:
- [ ] `npm test`, `npm run lint`, сборки кабинета и виджета, e2e виджета — код 0.

## Заметки

- Локально нет Docker и PostgreSQL: всё, что требует их запуска, честно помечается «не проверено, часть Б».
- Сервис писем (В-7) не подключён: на боевом письма не уходят; первый пользователь создаётся командой.

### developer, часть А (2026-12-08)

**Изменённые файлы**

Новые:
- `Dockerfile` — этапы `deps` → `build` (кабинет, виджет) → `app` (без dev-зависимостей, `npm ci --omit=dev --ignore-scripts`, пользователь `node`, `HEALTHCHECK` по `/health`); `caddy-build` (xcaddy + `caddy-ratelimit`) → `proxy`.
- `.dockerignore`, `docker-compose.prod.yml`, `deploy/Caddyfile`, `deploy/backup.sh`, `.env.production.example`, `docs/deploy.md`.
- `apps/api/src/shutdown.ts` — `closeOnSignals` (SIGTERM/SIGINT → `app.close()` → выход 0/1), `closeInOrder` (очередь раньше базы).
- `apps/api/src/cabinet-pages.ts` — раздача `apps/cabinet/dist` сервером при `NODE_ENV=production`.
- `apps/api/src/create-user.ts` (точка входа), `apps/api/src/create-user-command.ts` (логика), `apps/api/src/modules/accounts/verified-user.ts`.
- `apps/api/src/db/migrate.ts` (шаги), `apps/api/src/db/run-migrate.ts` (точка входа).
- Тесты: `apps/api/test/production-config.test.ts`, `shutdown.test.ts`, `cabinet-pages.test.ts`, `widget-script-cache.test.ts`, `create-user.test.ts`, `database-url-setting.test.ts`, `queue-grants.test.ts`, `migrations-atomic.test.ts`, `migrate-steps.test.ts`, `helpers/production-env.ts`.

Изменённые:
- `apps/api/src/config.ts` — поле `production`, обязательные настройки боевого сервера, `loadDatabaseSettings`.
- `apps/api/src/server.ts` — сборка кабинета на боевом, один хук закрытия (очередь → база), сигналы.
- `apps/api/src/app.ts` — опция `cabinetFiles`.
- `apps/api/src/db/queue.ts` — `serverQueueBehavior` (явно `persistQueueStats: false`, `persistWarnings: false`).
- `apps/api/src/modules/widget/script-route.ts` — копия скрипта в памяти, проверка `mtime` (security TASK-023, «на заметку» п. 5).
- `apps/api/db-init/queue-grants.sql` — права сужены.
- `apps/api/package.json` — `start`, `migrate`, `create-user`.
- `apps/api/tsconfig.json`, `packages/shared/tsconfig.json` — `erasableSyntaxOnly`.
- `eslint.config.js` — `create-user.ts` добавлен к точкам входа, которым можно подключать базу (как `server.ts`).
- `.env.example` (`MIGRATION_DATABASE_URL`, `CREATE_USER_PASSWORD`, про `NODE_ENV`), `.gitignore` (`!.env.production.example`), `apps/api/src/modules/accounts/README.md`.
- Тесты под новое правило «боевой сервер без полного набора настроек не запускается»: `config.test.ts` (поле `production`), `dev-letters.test.ts`, `tester-task-020.test.ts` (in-process проверки берут полный набор; запуск процесса с `NODE_ENV=production` теперь проверяет, что без настроек сервер не поднимается — с полным набором ему нужна живая база для очереди ботов).

**Решения**

1. Боевой запуск: `npm run start --workspace @saas/api` = `node --experimental-strip-types --disable-warning=ExperimentalWarning src/server.ts`. Node сам стирает типы, сборки нет. Почему не `tsc`: код и `@saas/shared` импортируют `.ts` с расширениями, сборка потребовала бы переписать импорты и собирать shared; почему не `tsx`: это dev-зависимость. На Node ≥ 22.18 стирание включено по умолчанию, флаг просто подтверждает; в образе `node:22.23.5-alpine`. `erasableSyntaxOnly` в tsconfig api и shared ловит недопустимый синтаксис на `tsc`. Проверено локально на Node 22.16: `/health` отвечает, маршруты кабинета грузятся, `migrate.ts`/`create-user-command.ts`/`queue.ts` импортируются. В Docker `CMD` вызывает `node` напрямую (не `npm`), чтобы SIGTERM доходил до сервера.
2. SIGTERM: раньше обработки не было (только хуки `onClose`). Теперь `closeOnSignals`; порядок закрытия явный (`closeInOrder`: очередь, потом пул), т. к. порядок хуков `onClose` одного уровня в документации Fastify не задан. На Windows сигнал процессу не проверить, поэтому тест без процесса (подменены источник сигналов и выход). В compose `stop_grace_period: 30s` (очередь ждёт задачи до 10 с).
3. Миграции. Drizzle 0.45 (`node_modules/drizzle-orm/pg-core/dialect.js`, `PgDialect.migrate`) применяет **все** ещё не применённые миграции **одной транзакцией** вместе с журналом — строже, чем «транзакция на миграцию»: сбой посередине 0005 откатывает весь запуск (тест `migrations-atomic.test.ts`, тот же код `PgDialect` у node-postgres). Схема очереди — официальной командой `pg-boss migrate` (CLI пакета, `dist/cli.js`): на пустой базе `plans.create`, на старой версии миграции со встроенной постройкой индексов; библиотека с `migrate: true` поручила бы индексы фоновому BAM, которого у приложения нет. Подключение pg-boss — переменными `PGBOSS_*` (пароль не в аргументах). Права — `queue-grants.sql` одним запросом (PostgreSQL выполняет многокомандный простой запрос одной транзакцией). Адрес владельца — отдельная переменная `MIGRATION_DATABASE_URL`, у `app` её нет.
4. Права `saas_app` на `pgboss` сужены (pg-boss 12.40.0, схема 48): `version` S,U; `queue` S,I,U; `schedule` S,I,U; `instance` S,I,U,D; `job_dependency` S,D; `job` S,I,U; `job_common` S,I,U,D; EXECUTE только `job_now()`, `create_queue(text, jsonb)`; без CREATE на схему; права по умолчанию на будущие таблицы сняты; файл сначала снимает всё (повторный запуск безопасен). Подобрано на деле: тест `queue-grants.test.ts` ставит схему от `saas_owner` (`getConstructionPlans` — тот же SQL, что CLI на пустой базе), выдаёт права и гоняет pg-boss ролью `saas_app` с настройками сервера и частыми фоновыми проходами (задачи, повтор упавшей, расписание с постановкой задачи, `supervise`, монитор, потоки, учёт экземпляров) — ни одной ошибки прав. Каждое право проверено снятием (без него тест падает с `permission denied`). `bam`, `warning`, `queue_stats`, `subscription` не выданы: обслуживание с `persistQueueStats: false`/`persistWarnings: false` их не трогает (разделы `queue_stats` создаёт и удаляет только владелец). PGlite — SET ROLE на соединение; на настоящем PostgreSQL — часть Б.
5. Первый пользователь: `npm run create-user --workspace @saas/api -- --email ...`; пароль из `CREATE_USER_PASSWORD` или первой строкой stdin, аргумент `--password` и лишние аргументы отклоняются без печати (текст ошибки `parseArgs` не выводится). Путь тот же, что у регистрации: пользователь + отметка подтверждения одной транзакцией `withoutAccount`, аккаунт с владельцем `ensureAccountOfUser`. Ролью `saas_app` (`DATABASE_URL`).
6. Кабинет раздаёт **сервер** (не Caddy): заголовки и правило «index.html для адресов кабинета» в коде и под тестами. Без `@fastify/static`: файлы сборки читаются в память при запуске, отдаётся только файл из списка — путь запроса не превращается в путь на диске (выход за папку невозможен), новых зависимостей нет. `index.html` и файлы вне `assets/` — `no-cache`; `assets/*` — `public, max-age=31536000, immutable`; адрес с точкой в последней части без файла — 404. Заголовки страниц: CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `nosniff`, HSTS. Сборка Vite проверена: `index.html` только с `<script type="module" src>` и `<link rel=stylesheet>`, в JS нет `eval`/`new Function`, стили Vue ставит через `cssText` (CSSOM, политика не запрещает). `/api*`, `/health`, `/api/widget.js` получают прежние заголовки (тест). На боевом нет сборки — сервер не запускается с понятной ошибкой.
7. Кеш `/api/widget.js`: копия в памяти, на запрос только `stat`; новая сборка отдаётся без перезапуска. Браузерный кеш прежний (`public, max-age=300`), сжатие — Caddy (`encode zstd gzip`). Файлы в образе принадлежат root, процесс — `node`: сервер не может изменить свой код и скрипт виджета.
8. Прокси — Caddy 2.11.9: сам получает и продлевает сертификат (у nginx нужен certbot с расписанием). Предела частоты в стандартном Caddy нет — модуль `github.com/mholt/caddy-ratelimit` собирается xcaddy (способ из описания официального образа), версия зафиксирована псевдоверсией master от 2026-06-12 (`v0.1.1-0.20260612195517-5625512f24f6`, по proxy.golang.org; релиз v0.1.0 2024 года старый). Пределы по IP: `/api/*` 300/мин, всё 1200/мин, вебхуки `/api/webhooks/*` без предела (Telegram шлёт события всех ботов с нескольких адресов; вебхук проверяет секрет). Тело ≤ 1 МБ (`request_body max_size`, как у Fastify). Журнал запросов Caddy выключен (токены в адресах ссылок из писем). Синтаксис сверен с документацией Caddy (`request_body`, `reverse_proxy`, `X-Forwarded-For`) и README модуля.
9. `TRUST_PROXY`: у Caddy постоянный адрес `172.31.240.10` в своей подсети `172.31.240.0/24` (compose), его и перечисляет `TRUST_PROXY` у `app`. Caddy по документации отбрасывает присланный клиентом `X-Forwarded-For` и ставит свой. Поведение Fastify 5.12 (`trustProxy`: список IP/CIDR, `docs/Reference/Server.md`) уже покрыто `trust-proxy.test.ts`; на боевом переменная теперь обязательна.
10. Настройки боевого (`NODE_ENV=production`): обязательны `DATABASE_URL`, `CABINET_URL` (только https), `CABINET_ORIGINS`, `PUBLIC_URL` (https — было), `BOT_TOKEN_ENCRYPTION_KEY`, `TRUST_PROXY` (пустой список тоже ошибка); в ошибке все недостающие имена, без значений. Compose собирает `DATABASE_URL`/`MIGRATION_DATABASE_URL` из паролей `.env`, поэтому пароли создаются `openssl rand -hex 24` (без символов, требующих кодирования).
11. Образы точных версий: `node:22.23.5-alpine`, `postgres:18.7-alpine` (в разработке `18-alpine`), `caddy:2.11.9`/`2.11.9-builder` — наличие тегов проверено в Docker Hub. Журналы контейнеров ограничены (json-file 5×10 МБ). Порт базы наружу не открыт, наружу только 80/443 у `proxy`.

**Не проверено (нет Docker и PostgreSQL на машине разработки), часть Б**

- Сборка обоих образов (в т. ч. xcaddy с модулем на Caddy 2.11.9), `docker compose -f docker-compose.prod.yml config`, `caddy validate` для `deploy/Caddyfile` — ни разу не запускались. Попытка проверить Caddyfile скачанной сборкой Caddy с модулем отклонена правами среды; попытка повторить этапы Dockerfile в папке на диске прервана: на диске C: машины разработки кончилось место (осталось ~260 МБ; временная папка удалена).
- Всё, что идёт в настоящий PostgreSQL: `init-roles.sh` на 18.7, `migrate` (Drizzle через node-postgres, `pg-boss migrate` ролью `saas_owner`, права), работа сервера ролью `saas_app`, `create-user` в контейнере, `backup.sh` и восстановление `pg_restore --clean --single-transaction`.
- HTTPS, перевод http→https, `HEALTHCHECK` (wget), `docker stop` → корректное закрытие, IP клиента за Caddy, ответы 429/413 от Caddy, CSP кабинета в настоящем браузере.

**Список проверок части Б** (собран из `docs/board/README.md`, пункты «026», и из решений выше)

1. `docker compose -f docker-compose.prod.yml config` без ошибок; `up -d --build` собирает оба образа; `docker compose ... exec proxy caddy validate --config /etc/caddy/Caddyfile`.
2. База: роли `saas_owner`/`saas_app` созданы `init-roles.sh`, `migrate` завершился `Exited (0)`; повторный `up -d` (второй запуск `migrate`) тоже 0.
3. Права на настоящем PostgreSQL: `\dp pgboss.*` совпадает со списком из решения 4; `saas_app` не может `CREATE TABLE pgboss.x`, `DELETE FROM pgboss.version`; сервер ролью `saas_app` работает с `schedule: true` — в журнале `app` нет `permission denied` хотя бы час (проход очистки в :17), задача `cleanup` выполняется (TASK-027, TASK-024).
4. Миграции: сбой посередине откатывает весь запуск (TASK-022) — по желанию повторить `migrations-atomic` на копии базы.
5. Первый пользователь: `create-user` в контейнере (TTY), вход в кабинет; пароль не в журналах.
6. `https://ДОМЕН/health` → `{"status":"ok"}`; http → https; сертификат выдан.
7. Заголовки: страница кабинета — CSP, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` (TASK-020), HSTS, `index.html` `no-cache`, `assets/*` долгий кеш; в консоли браузера нет нарушений CSP; `/api/widget.js` — `text/javascript`, `public, max-age=300`, сжатие.
8. `NODE_ENV=production`, `DEV_LETTERS` не задан, `/api/dev/letters` → 404 (TASK-020).
9. IP клиента: в журнале `app` у запросов настоящий IP посетителя, не `172.31.240.10`; подделанный `X-Forwarded-For` от клиента не проходит.
10. Пределы прокси: >300 запросов в минуту на `/api` с одного IP → 429 от Caddy; тело >1 МБ → 413; вебхуки не ограничиваются (TASK-021, TASK-025, TASK-027: общий предел изменяющих и GET-запросов кабинета, общий предел по IP на `/api`).
11. `docker compose ... stop app` → в журнале корректное закрытие, код 0, не SIGKILL.
12. Бот вживую (TASK-024): подключение токена, вебхук на `PUBLIC_URL`, getMe с неверным токеном (404), смена токена; `BOT_TOKEN_ENCRYPTION_KEY` из `.env`.
13. Событие Telegram с `\u0000` в тексте (jsonb, ответ 500?) (TASK-024); предел тела вебхука для `text/plain` (TASK-024).
14. Ответ менеджера посетителю, который заблокировал бота (403) (TASK-025); длина 4096 с эмодзи — как считает Telegram (TASK-025).
15. Курсор истории чата «из далёкого будущего» на настоящем PostgreSQL (TASK-025, tester).
16. Виджет на настоящем сайте с доменом сервиса: скрипт грузится, визит, переход в бота, чат в кабинете (TASK-023/024/025); права на файл сборки виджета в контейнере (`ls -l apps/widget/dist` — владелец root).
17. `backup.sh` вручную и по cron; восстановление на копии сервера или в отдельной базе.
18. Журналы контейнеров ограничены (`docker inspect` → `LogConfig`).

**Результат прогона (2026-12-08)**: `npm test` — 128 файлов, 3440 тестов, код 0; `npm run lint` — код 0; сборки кабинета и виджета — код 0; `npm run test:e2e --workspace apps/widget` — 21 passed, код 0.

**Проверка**

```
npm test
npm run lint
npm run build --workspace apps/cabinet
npm run build --workspace apps/widget
npm run test:e2e --workspace apps/widget
```

Отдельно: `npx vitest run apps/api/test/queue-grants.test.ts` (права очереди), `apps/api/test/cabinet-pages.test.ts`, `apps/api/test/create-user.test.ts`, `apps/api/test/production-config.test.ts`.
Запуск как на боевом без Docker (Node 22): `npm run build --workspace apps/cabinet`, затем `npm run start --workspace @saas/api` с переменными из `.env.production.example` (нужен живой PostgreSQL).

### главная сессия, 2026-12-08, решения по вопросам developer (часть А)

1. Команды `start`, `migrate`, `create-user` добавлю в таблицу команд `CLAUDE.md` при приёмке части А.
2. `apps/api/src/create-user.ts` в списке точек входа ESLint (рядом с `server.ts`) — согласовано, reviewer проверяет, что исключение узкое.
3. Сторонний модуль предела частоты Caddy на коммите master — риск сборки в части Б. Запасной путь: если модуль не соберётся с Caddy 2.11.9, убрать его и оставить пределы приложения (они есть); записать в `docs/deploy.md`.
4. Репозиторий открытый или закрытый — вопрос владельцу (шаг клонирования в инструкции).
5. Изменение `tester-task-020.test.ts` (процесс с `NODE_ENV=production` теперь завершается с кодом 1 без полного набора настроек) — reviewer проверяет, что отсутствие маршрута писем на боевом по-прежнему покрыто другим тестом.

### главная сессия, 2026-12-08, ответ владельца

- Репозиторий на GitHub открытый: в `docs/deploy.md` шаг клонирования — обычный `git clone` по https, без токена. Следствие: в репозитории не должно быть ни одного секрета (проверить при приёмке: `.env` не в истории, примеры без значений).
