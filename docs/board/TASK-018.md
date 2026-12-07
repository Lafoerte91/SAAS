# TASK-018. Хвосты защиты слоя данных и мигающий тест запуска

- Статус: done
- Исполнитель: developer
- Этап: 1
- Раздел ТЗ: 11
- Зависит от: TASK-016

## Цель

Закрыть низкие находки Н-1…Н-4 из `docs/security/TASK-016.md` и убрать нестабильность теста `server-start.test.ts`, который под нагрузкой не укладывается в предел времени. Режим срочной сдачи: один круг, без расширения объёма.

## Критерии приёмки

- [x] Н-1: у `Proxy` в `closable` и `closableSession` ловушки `setPrototypeOf` и `preventExtensions` бросают ошибку; тест.
- [x] Н-2: селектор ESLint ловит `_prepare` (`^(_?prepare|_)$`); `session.transaction` в `closableSession` запрещён; тест.
- [x] Н-3: функция в `cause` не переносится в копию ошибки; тест: текст ошибки базы не попадает в журнал.
- [x] Н-4: в `src/modules/**` запрещён импорт типов `PgTransaction`, `PgDatabase`, `PgSession` из `drizzle-orm/pg-core`; предел в комментарии `access.ts` уточнён.
- [x] `server-start.test.ts`: меньше запусков отдельного процесса (общий запуск, где возможно) или проверка без отдельного процесса, где это не теряет смысла; тест стабилен: 5 полных прогонов `npx vitest run --project api` подряд без падений, время в «Заметках».
- [x] Прогоны: `npx vitest run --project api`, `npx eslint apps eslint.config.js`, `npx tsc --noEmit -p apps/api`, `npx prettier --check apps/api eslint.config.js`.

## Заметки

### developer, 2026-12-04

**Тест запуска (`apps/api/test/server-start.test.ts`).** Запусков отдельного процесса было 7, стало 3 (по одному на исход: неверные настройки, сбой `listen`, успешный старт). Три запуска идут одновременно (`describe.concurrent`). Предел ожидания процесса 60 с вместо 25 с (тест 70 с): под нагрузкой один холодный запуск `tsx` занимал больше 25 с при верном коде; зависший процесс по-прежнему даёт падение (снимается по пределу, `exitCode` null). В тесте `/health` добавлен предел ожидания строки «Сервер запущен», чтобы при сбое процесс снимался в `finally`, а не оставался с открытым портом.

Что стало с каждым прежним тестом (тестов с меткой `tester:` в этом файле не было):

| Прежний тест (процесс) | Теперь |
|---|---|
| `PORT=abc`: код 1, «Неверные настройки сервера», `PORT` | объединён: запуск 1 (`PORT=abc` и `HOST` из пробелов), те же проверки |
| `HOST` из пробелов: код 1, заголовок, `HOST` | объединён: запуск 1, те же проверки. По отдельности каждую переменную проверяет `config.test.ts` (`loadConfig` без процесса: «PORT не число», «HOST из одних пробелов», «называет обе переменные») |
| ошибка настроек без стека | объединён: запуск 1, `stderr` без `
 at` |
| занятый порт: код 1, «Сервер не запустился» | объединён: запуск 2 |
| занятый порт: `EADDRINUSE`, без стека, в журнале запись со стеком | объединён: запуск 2, все проверки сохранены |
| `HOST=203.0.113.1`: код 1, процесс не висит | без процесса: `buildApp().listen()` на этом адресе отказывает (не висит), `startupFailureLine(ошибка)` даёт «Сервер не запустился … EADDRNOTAVAIL» без стека. Путь `catch → stderr → exit(1)` в `server.ts` один на любой сбой `listen` и проверен запуском 2 |
| верные настройки: `GET /health` | остался: запуск 3 |

Время `npx vitest run --project api`:
- до: 141 с (run2, run3: по одному падению), мой прогон до правок 174 с, файл `server-start` 108 с, 1 падение (`exitCode` null);
- после, 5 прогонов подряд: 114 / 105 / 83 / 75 / 80 с, все 30 файлов и 720 тестов зелёные; `server-start` 13–19 с (самый долгий запуск), отдельный запуск 8–19 с при пределе 60 с.

**Н-1.** `access.ts`, `forbiddenReflection`: ловушки `setPrototypeOf` и `preventExtensions` бросают `TransactionInternalsError` (у `tx` и `session`). Тесты: `db-transaction-guards.test.ts`, 4 строки в таблице «внутри работы …».

**Н-2.** `eslint.config.js`: селекторы `^(_?prepare|_)$` (4 места: точка, скобки, деструктуризация двух видов). `access.ts`, `closableSession`: `session.transaction` отдаёт функцию, которая бросает `TransactionInternalsError` в работе и `TransactionClosedError` после неё. Почему функция, а не бросок при чтении поля: тест `tester:` (`tester-task-016-guards.test.ts`, «метод transaction, сохранённый в работе…») читает поле в работе и ждёт `TransactionClosedError` при вызове после неё; тест не менялся и проходит. Тесты: `db-transaction-guards.test.ts` («session.transaction внутри работы»), `db-code-rules.test.ts` (4 случая `_prepare`).

**Н-3.** `log-database-errors.ts`, `copyError`: `cause`-функция в копию не переносится. Тесты: `logging-database-errors.test.ts`, «cause функцией…» (DrizzleQueryError и ошибка драйвера, `{ err }` и `log.error(e)`).

**Н-4.** `eslint.config.js`: в блоке модулей `no-restricted-imports` для `drizzle-orm/pg-core` с `importNames: PgTransaction, PgDatabase, PgSession` и своим текстом. Пределы в комментарии `access.ts` уточнены (одно `as PgTransaction`, `_prepare`, `session.transaction`, общие прототипы Drizzle). Тесты: `db-code-rules.test.ts`, 3 случая.

Расхождение с отчётом security по Н-4: импорт `drizzle-orm/pg-core` в модулях **уже был запрещён целиком**, случайно: шаблон драйверов `'pg-*'` (синтаксис gitignore) совпадает с частью пути `pg-core`, как и с любым `…/pg-что-то`. Отчёт проверял только `tsc`. Поэтому красный тест на сам запрет невозможен; красным был тест на отдельное правило с текстом причины (Н-4). Шаблон `'pg-*'` не трогал (сужение ослабило бы запрет, вне объёма). Следствие для будущих задач: модуль не может импортировать из `drizzle-orm/pg-core` ничего (в том числе `PgColumn`); сейчас модулям это не нужно, схема лежит в `db/`.

Изменённые файлы: `apps/api/src/db/access.ts`, `apps/api/src/log-database-errors.ts`, `eslint.config.js`, `apps/api/test/server-start.test.ts`, `apps/api/test/db-transaction-guards.test.ts`, `apps/api/test/db-code-rules.test.ts`, `apps/api/test/logging-database-errors.test.ts`, `docs/board/TASK-018.md`.

Проверка (из корня): `npx vitest run --project api` (30 файлов, 720 тестов), `npx eslint apps eslint.config.js`, `npx tsc --noEmit -p apps/api`, `npx prettier --check apps/api eslint.config.js`: всё чисто. Ничего не устанавливалось, коммита нет.

2026-12-04, главная сессия, ответ на открытый вопрос 1: запрет импорта `drizzle-orm/pg-core` в модулях целиком оставить и сделать явным (не случайным совпадением шаблона `pg-*`): модулям таблицы и типы нужны только из `db/index.ts`. Отдельное правило с текстом причины для `PgTransaction`, `PgDatabase`, `PgSession` оставить. Правку внести в следующей задаче, которая трогает `eslint.config.js` (TASK-019).

### reviewer, 2026-12-04

Принято, блокирующих замечаний нет. Прогоны: `npx vitest run --project api` дважды (30 файлов, 720 тестов, 101 с и 72 с), `tsc`, `eslint`, `prettier` чисто. Семь запусков `server-start` сведены к трём без потери смысла проверок (сверка с `git show HEAD:`). Н-1…Н-4 закрыты.

Рекомендации, не блокируют:
1. `server-start.test.ts:108,135`: запуски 2 и 3 одновременно ищут свободный порт «открыл и закрыл»; теоретически один порт обоим (ложное падение, не ложный успех).
2. `server-start.test.ts:144`: у `fetch` нет предела времени; правка `AbortSignal.timeout(10_000)`.
3. `eslint.config.js:110`: правило Н-4 смотрит точное имя `drizzle-orm/pg-core`; в TASK-019 запретить и `drizzle-orm/pg-core/*`.
4. Таблица в заметках developer разорвана переносом строки (косметика).

### tester, 2026-12-07

Правок прошлого запуска tester в рабочей копии не было (меток `tester:` в файлах TASK-018 нет), начал заново.

**Прогоны (из `c:/Projects/SAAS`).**
- До правок: `npx vitest run --project api`: 30 файлов, 720 тестов, всё зелёное, 183 с. `eslint`, `tsc --noEmit -p apps/api`, `prettier --check apps/api eslint.config.js`: чисто.
- После правок: `npx vitest run --project api`: 34 файла, 783 теста зелёные (в том числе 30 новых и `server-start`), 247 с. Падают 2 файла целиком при загрузке: `auth-routes.test.ts`, `auth-units.test.ts` — новые незакоммиченные тесты параллельной TASK-019, нет модулей `src/modules/auth/*` (красная фаза TDD). К TASK-018 не относятся.
- `npx eslint apps eslint.config.js`: чисто.
- `npx tsc --noEmit -p apps/api`: ошибки только в файлах TASK-019 (`auth-routes.test.ts`, `auth-units.test.ts`, `config-cabinet.test.ts`: нет модулей auth, нет поля `cabinet`). В файлах TASK-018 ошибок нет.
- `npx prettier --check apps/api eslint.config.js`: замечание только к `auth-routes.test.ts` (TASK-019).

**Сверка с критериями.** Н-1…Н-4 и `server-start` покрыты тестами developer; пробелы закрыл граничными случаями ниже.

**Дописал** (`apps/api/test/tester-task-018.test.ts`, 30 тестов, все `tester:`):
- Н-1: путь из отчёта security (`setPrototypeOf(tx, Object.create(proto, { execute }))`) бросает, подменённый `execute` не вызывается после работы; `Reflect.setPrototypeOf`, `Reflect.preventExtensions`, `Object.freeze`, `Object.seal` у `tx`, `Object.freeze(session)` бросают `TransactionInternalsError`; после неудачных `freeze`/`setPrototypeOf` `tx` остаётся расширяемым и запросы в работе идут; следующая работа после попытки `setPrototypeOf(tx, {})` идёт обычно; у сохранённого `tx` после работы обе операции бросают.
- Н-2: `Object.getPrototypeOf(session).transaction.call(session, cb)` и `Reflect.get(session, 'transaction')(cb)` бросают `TransactionInternalsError`, `cb` не запускается. ESLint: `q?._prepare()`, `q?.['_prepare']`, `q._prepare.call(q)`, `(q as …)._prepare()` запрещены; `prepared`, `prepareInvoice`, `_prepared`, `__prepare`, `preparation` не запрещены (шаблон не шире нужного).
- Н-3: `cause`-функция глубже в цепочке, в `errors` у `AggregateError`, `cause`-функция, которая сама бросает (запись не падает), ошибка из маршрута (ответ 500 и журнал без секрета); запись в журнал не меняет саму ошибку.
- Н-4: `import { type PgTransaction }`, псевдоним `as Full`, `export type { PgSession } from`, `export { PgDatabase } from` в модуле запрещены с текстом Н-4; вне `src/modules` правило Н-4 не срабатывает.
- `server-start.test.ts`: у `fetch` к `/health` предел `AbortSignal.timeout(10_000)` (рекомендация 2 reviewer). Рекомендацию 1 (гонка за свободный порт) не трогал: даёт только ложное падение.

Код продукта не менял. Итог: тесты TASK-018 зелёные, критерии покрыты, ошибок в коде нет. Статус `security`.

Дополнение 2026-12-07 (по 3 падениям из 297 у security): тест «HOST — адрес, которого нет на машине…» в `server-start.test.ts` шёл с пределом 5 с по умолчанию, `buildApp()` + `listen` под нагрузкой не укладывались; дал ему `{ timeout: testLimit }`. Других тестов без предела в файле нет. Файл 3 раза подряд: 4/4 зелёные (67, 40, 32 с). Полный `npx vitest run --project api`: 858 из 860 зелёные, 266 с; красные только чужие: `auth-routes.test.ts` (TASK-019) и `db-errors.test.ts` «неверная строка вместо номера пользователя: 22P02» — ждёт `DatabaseError`, получает `InvalidIdError: номер не UUID` из незакоммиченных правок TASK-019 (`src/ids.ts`, `modules/accounts`), к TASK-018 не относится. `npx prettier --check apps/api`: чисто.

### security, 2026-12-07

Чисто, находок «средний» и выше нет. Отчёт: `docs/security/TASK-018.md`. Статус не меняю (`security`).

- Н-1…Н-4 закрыты по существу (опыты на `pg.Pool` с заглушкой, журнал через `loggerOptions`, ESLint `lintText`). `session.transaction` и `getPrototypeOf(session).transaction.call(session)` бросают, точки сохранения работают; `cause`-функция не вызывается и не переносится; `PgTransaction` из `drizzle-orm/pg-core` и подпутей в модулях ловится.
- С18-1 (низкий, намеренный обход): `Object.getPrototypeOf(tx).execute = …` (запись в общий прототип вместо `setPrototypeOf`) по-прежнему захватывает сырой `tx`, запрос после работы уходит в чужую транзакцию. Тот же класс, что записанный предел «изменение общих прототипов Drizzle». Предлагаю дописать пример в пределы `access.ts` (или ловушка `getPrototypeOf` + правило ESLint) в следующей задаче, трогающей эти файлы.
- Тест запуска ложного успеха не даёт. Наблюдение (не безопасность): в первом моём прогоне под нагрузкой 3 падения в `server-start.test.ts`, повтор зелёный; у теста `203.0.113.1` нет своего `timeout` (по умолчанию 5 с).
- `npm audit --omit=dev`: 0.

### главная сессия, 2026-12-07

Принято, `done`. Security: находок уровня «средний» и выше нет; С18-1 (подмена `execute` через общий прототип Drizzle изнутри модуля, намеренный обход) — в известные пределы, пример дописать в комментарий пределов `access.ts` в следующей задаче, которая трогает этот файл. Тест запуска: после правки tester (предел у теста `203.0.113.1`) файл зелёный 3 раза подряд. Коммит вместе с TASK-016 и после TASK-019: файлы `access.ts`, `logger.ts`, `eslint.config.js` смешаны с её правками.
