# Проверка безопасности TASK-016: закрытие Н-5, Н-6, Н-7 (повторная проверка TASK-014)

- Дата: 2026-12-04
- Проверял: security
- Файлы: `apps/api/src/log-database-errors.ts`, `apps/api/src/logger.ts`, `apps/api/src/db/access.ts`, `eslint.config.js`, тесты `apps/api/test/{logging-database-errors,logging-database-errors-fields,db-transaction-guards,db-transaction-type,db-code-rules}.test.ts`, `apps/api/package.json`, `package-lock.json`.
- Опыты (без сети, портов и установки): `C:\Users\gavri\AppData\Local\Temp\claude\263099ec2456489e\1bf19e7f-4f1e-4430-b097-e3dfa3a839e3\scratchpad\sec016\` (`pg.mts`: серверный путь `pg.Pool` с заглушкой соединений; `pgl.mts`: PGlite; `log.mts`: журнал; `lint.mjs`, `lint2.mjs`: ESLint через `lintText`; `types-probe.mts` + `tsconfig.json`: проверка типов; `enc/`: разрешение пути с `%62`). Полный набор тестов не запускался (его гоняет tester).

## Вердикт

**Чисто.** Находок уровня «средний» и выше нет. Н-5, Н-6, Н-7 закрыты в объёме критериев. Четыре низкие находки: все требуют намеренного кода внутри работы (обход, а не случайная ошибка) или редкого вида ошибки; на сервере без такого кода не воспроизводятся. Рекомендую закрыть Н-1 и Н-3 сейчас (по 2–5 строк), Н-2 и Н-4 записать в «Известные пределы».

## Что проверено

### 1. Н-5: ошибка базы в журнале

Подтверждено опытами `log.mts` и скриптами reviewer `rv16b`–`rv16d` на текущем коде:
- сериализатор `err` и хук `logMethod` убирают `DrizzleQueryError` и ошибку драйвера (`params`, `query`, `detail`) на любом месте: сама запись, `cause` (глубина 1–20 000), `errors`, поле ошибки, простой объект и массив под любым ключом, второй и следующие аргументы (`%s`, `%j`, `%o`, текст не строкой), `child({ err })` (pino применяет сериализаторы к привязкам);
- без текста записи `msg` подставляется постоянный;
- ссылка, встреченная сначала на глубине 99, а потом мелко, секрета не даёт (копия на глубине обрезается меткой);
- ключ-символ, лишнее поле массива: pino их не пишет, утечки нет;
- `DOMException`, причина `AbortSignal`, `TypeError` с `cause` (вид ошибки `fetch`): запись не бросает, вывод совпадает с pino без хука;
- ошибка пула `pool.on('error')` (`server.ts:30`) идёт через тот же сериализатор; `pg-protocol` всегда ставит поле `detail` (`parser.js:309`), поэтому сырая ошибка драйвера опознаётся.

Записанные пределы (комментарий над `hideDatabaseErrors`, `log-database-errors.ts:148-168`) воспроизводятся и описаны верно. Новая утечка вне записанного: Н-3 ниже.

Оценка пределов для будущего кода (регистрация, вход, чаты):

| Предел | Достижим в будущем коде | Почему |
|---|---|---|
| текст из ошибки: `log.error(e.message)`, `` `сбой: ${e}` ``, `{ err: e }, e.message` | **да, самый вероятный** | привычный вид записи. Опасен только внутри работы: снаружи `withAccount` ошибка уже `DatabaseError` с постоянным текстом |
| простой объект `{ detail: e.detail, params }`, свои поля из ошибки | да | «запишу подробности нарушения уникальности» |
| текст ошибки в ответ клиенту: `throw new HttpError(409, e.message)` | да | не журнал, но тот же источник. `error-handlers.ts` текст 4xx заменяет, а свой обработчик модуля может отдать его как есть |
| `child({...})` / `setBindings` с ошибкой | маловероятно | привязки задают номер запроса и пользователя, не ошибки |
| `defaultErrorLog` Fastify | только при своём `setErrorHandler`, перебрасывающем ошибку | сейчас один обработчик (`error-handlers.ts`) |
| `toJSON`, свои классы, `Map`/`Set` | маловероятно | `Map` и `Set` pino пишет как `{}`, утечки нет; свой класс с полем-ошибкой утечёт |
| `Error` с `message` не строкой | нет | Drizzle, pg и PGlite дают строку |
| предел глубины 100 | нет | обхода не открывает: глубже пишется метка |
| `cause`-функция (Н-3) | маловероятно | в коде TypeScript так не пишут; VError хранит причину в `jse_cause` и очищается |

### 2. Н-6: охрана транзакции

PGlite (`pgl.mts`) и `pg.Pool` с заглушкой соединений (`pg.mts`, пул из одного соединения: «утёкший» запрос попадает внутрь чужой транзакции B):

| Путь | Результат |
|---|---|
| `Object.getOwnPropertyDescriptor(tx, 'session')`, `Object.keys/entries(tx)`, `{ ...tx }`, `Object.assign({}, tx)`, `Object.freeze(tx)` | `TransactionInternalsError` |
| `tx.session.client`, дескриптор `client` у `session` | `TransactionInternalsError` |
| построитель `tx.select().from(t).session.client`, `tx.$count(t)` | `TransactionInternalsError` (у построителя обёрнутая `session`) |
| точка сохранения: `sp._.session.client`, дескриптор `session` у `sp`, сохранённый `sp.execute` после работы | закрыто / `TransactionClosedError` |
| сохранённый метод `session.execute` после работы | `TransactionClosedError` (`guardedMethod`) |
| `Object.getPrototypeOf(session).execute.call(session, …)` | `this` = обёртка, `this.client` бросает: закрыто |
| `Reflect.ownKeys(tx)` | только имена полей, значений нет: безопасно |
| `Reflect.get(tx, '_').session.client`, `session.prepareQuery(...).client` | сырой клиент: записанные пределы |
| `Object.setPrototypeOf(tx, …)` | **не закрыто** (Н-1) |
| `tx.select()…_prepare()`, `session.transaction(cb)` | **сырой клиент после работы** (Н-2, нужно приведение типа) |

Новых путей сами ловушки не открыли: `set`/`defineProperty` Drizzle на `tx` и `session` в работе не вызывает (обычный запрос, точка сохранения, параллельные транзакции проходят). `guardedMethod` отдаёт новую функцию на каждое чтение; `session.constructor` в обёртке вызвать нельзя (класс без `new`, стрелочная функция не конструктор). Побочный эффект без риска: если работа вернёт сам `tx`, после фиксации `await` читает `tx.then` и получает `TransactionClosedError`.

### 3. Н-7: правила ESLint (`lint.mjs`, `lint2.mjs`)

- Все 8 расширений (`ts, tsx, mts, cts, js, jsx, mjs, cjs`) в `src/modules`: `sql.raw`, `import pg`, `db\access.ts`, `createRequire` из `module`, `cause` в работе ловятся.
- Пути: `db\access.ts`, `DB\access.ts`, `..\..\db\access.ts`, `db/./access.ts`, `db//access.ts`, `db/index.ts/../access.ts`, `import('…db\access.ts')`, `export * from '…db\access.ts'` ловятся; `db\index.ts` и `db/index.ts` разрешены.
- `require('pg')`, `require('../../db/access.ts')`, `require('node:module')` в `.cjs` и `import pg = require('pg')` в `.cts` ловит `@typescript-eslint/no-require-imports` (из `tseslint.configs.recommended`), а не правило Т-4.
- `cause` внутри работы: `{ cause: e }`, `Object.assign(err, { cause: e })` ловятся; `new Error(String(e))` ловит `preserve-caught-error`; `cause` снаружи вызова разрешён.
- Не ловятся (на заметку, намеренные обходы): путь `'../../d%62/access.ts'` (tsx и `node --experimental-strip-types` разрешают его в `db/access.ts`, опыт `enc/`), `promise.then(ok, (e) => { throw new Error('x', { cause: e }) })`, `process.getBuiltinModule` (записан).

### 4. Суженный тип `Transaction` (`types-probe.mts`, `tsc` со строгими настройками проекта)

- `tx.execute(String(x))`, `tx._`, `tx.session`, `tx.$client`, `…_prepare()`: ошибки типов.
- Обходы, которые компилируются:
  - `tx as PgTransaction<PgQueryResultHKT>`: **одно** приведение, без `unknown`, возвращает полный тип (`execute(строка)`, `_.session`). Тип `PgTransaction` модуль может импортировать из `drizzle-orm/pg-core`: этот путь ESLint модулям не запрещает. Запись в «Известных пределах» (`access.ts:230`) говорит только об `as unknown as`;
  - `tx.execute(text as unknown as SQL)`: двойное приведение;
  - `Object.getPrototypeOf(tx)`, `Reflect.get(tx, '_')`: дают `any` без приведения (Н-1, записанный предел).
- Все обходы видны в коде строкой с `as`, `Reflect` или `Object.setPrototypeOf`: их ловит ревью.

### 5. Не стала ли защита журнала источником риска (отказ в обслуживании)

`log.mts`, время одной записи с хуком и в pino без хука:

| Запись | С хуком | pino |
|---|---|---|
| `ZodError`, 100 000 ошибок (строка журнала 36 МБ) | 649 мс | 272 мс |
| массив из 1 000 000 чисел | 416 мс | 81 мс |
| объект с 200 000 ключей | 901 мс | 227 мс |
| 1000×1000 общих ссылок | 106 мс | 107 мс |

- Рост линейный, экспоненты нет (копии запоминаются в `Map`); глубина ограничена 100 уровнями, переполнения стека нет (reviewer: до 20 000 уровней). Хук вызывается только для включённых уровней.
- Хук добавляет к уже дорогой записи большого объекта в 2,5–5 раз больше времени, но сама такая запись блокирует сервер и без хука. От пользователя большой объект в журнал сейчас не доходит: маршрутов с телом-массивом нет. Будущий путь: `ZodError` от тела 1 МБ с массивом пишется целиком (`error-handlers.ts:42`). Правило ниже (ограничение длины массивов в схемах).
- Медленного хука на каждую запись нет: на обычных записях reviewer измерил 1–8 мкс.

### 6. Зависимости

- `npm audit --omit=dev`: **0 уязвимостей**.
- `pino 10.4.0` записан в `apps/api/package.json` точной версией. `npm ls pino`: одна копия, у Fastify `deduped`. В `package-lock.json` только строка зависимости рабочего пакета.
- `npm audit` вместе с dev-зависимостями: 9 средних (`esbuild` из `@esbuild-kit`, `glob`, `minimatch`), только в инструментах разработки, в сервер не входят, TASK-016 их не добавляла.

## Находки

### Н-1 (низкий). Нет ловушек `setPrototypeOf` и `preventExtensions`: сырой `tx` захватывается без приведения типа

- Где: `apps/api/src/db/access.ts:247-260` (`forbiddenReflection`), `:338` (`tx.execute(sql\`select 1\`)` на сыром `tx`).
- Суть: у обёртки нет ловушки `setPrototypeOf`, поэтому `Object.setPrototypeOf(tx, …)` меняет прототип настоящей транзакции Drizzle. После работы `runTransaction` вызывает `tx.execute` у сырого объекта, и подменённый метод получает сырую транзакцию в `this`. Приведение типа не нужно (`Object.getPrototypeOf` даёт `any`), ESLint этого не ловит.
- Воспроизведение (`sec016/pg.mts`, раздел «setPrototypeOf»):
  ```ts
  await withAccount(A, async (tx) => {
    const proto = Object.getPrototypeOf(tx);
    Object.setPrototypeOf(tx, Object.create(proto, {
      execute: { value(q) { leaked = this; return proto.execute.call(this, q); } },
    }));
  });
  // потом, пока на этом соединении идёт транзакция аккаунта B:
  await leaked.execute(sql`select current_setting('app.account_id', true)`); // → id аккаунта B
  ```
  На `pg.Pool` запрос ушёл в чужую транзакцию B и прочитал её настройку аккаунта; `leaked.session.client` это сырой `PoolClient`. PGlite запрос после конца транзакции отклоняет сам. `Object.setPrototypeOf(tx, {})` ломает откат: Drizzle не может отправить `ROLLBACK` и возвращает соединение в пул с открытой транзакцией.
- Почему низкий: это намеренный код в работе, тот же класс, что `Reflect.get(tx, '_')`. Но критерий Н-6 закрывал отражение, а эта ловушка пропущена.
- Как исправить: добавить в `forbiddenReflection` `setPrototypeOf()` и `preventExtensions()`, которые бросают `TransactionInternalsError` (`Object.freeze(tx)` сейчас успевает сделать сам объект нерасширяемым до броска в `defineProperty`). Тест: `Object.setPrototypeOf(tx, {})` и `Object.preventExtensions(tx)` бросают, у `tx` и `session`. В «Известные пределы» дописать: изменение общих прототипов Drizzle (`Object.getPrototypeOf(Reflect.get(tx, 'session')).grab = function () { return this }` отдаёт сырую `session`, опыт `pg.mts`) ловушками не закрывается, его ловит ревью.

### Н-2 (низкий). `…_prepare()` у построителя и `session.transaction(cb)` отдают сырое соединение, которое живёт после работы

- Где: `eslint.config.js:49` (селектор `^(prepare|_)$` не видит `_prepare`); `access.ts:304-314` (`guardedMethod` проверяет закрытие только в момент вызова, а возвращённый объект не охраняется); «Известные пределы» (`access.ts:205-235`) этих двух путей не называют.
- Воспроизведение (`pg.mts`, пул из одного соединения):
  - `const p = (tx.select().from(accounts) as any)._prepare();` в работе, после неё `await p.execute()` внутри транзакции B: **запрос дошёл** с `app.account_id` = B;
  - `(tx as any).session.transaction(async (raw) => { saved = raw; })`: `raw` это сырая `NodePgTransaction` с сырым `PoolClient`, а её `commit` фиксирует внешнюю транзакцию раньше времени; после работы `saved.execute(q)` в транзакции B: **дошёл**.
  - PGlite: `_prepare().execute()` после работы отклонён самим PGlite, `session.transaction` падает (`this.client.transaction is not a function`).
- Почему низкий: оба пути требуют приведения типа (`_prepare` и `session` в типах Drizzle нет, проверено `tsc`), то есть видны в коде.
- Как исправить: селектор `^(_?prepare|_)$` (или `^_` для всех внутренних полей) в `sqlFromStringsSelectors`; в `closableSession` бросать `TransactionInternalsError` на `transaction` (точки сохранения идут через `PgTransaction.transaction`, а не через `session.transaction`); оба пути дописать в «Известные пределы».

### Н-3 (низкий). `cause`-функция выводит ошибку базы в журнал целиком

- Где: `apps/api/src/log-database-errors.ts:116-129` (`copyError` переносит `cause` типа `function` как есть: `withoutDatabaseErrors` пропускает не-объекты), `node_modules/pino-std-serializers/lib/err-helpers.js:16-27` (pino вызывает `err.cause()` и пишет результат в `message` и `stack` цепочки).
- Воспроизведение (`log.mts`):
  ```ts
  const e = new Error('обёртка'); e.cause = () => drizzleQueryError;
  log.error({ err: e }, 't'); // "message":"обёртка: duplicate key anna-secret@x.ru", в stack текст запроса
  ```
  То же через `log.error(e)` с ошибкой драйвера: секрет в `stack`.
- Почему низкий: такой вид причины (стиль VError/NError) в коде TypeScript маловероятен; у VError причина лежит в поле `jse_cause` и очищается.
- Как исправить: в `copyError` функцию в поле `cause` не переносить (записать `undefined`) или вызвать её и очистить результат. Тест: `cause = () => dz` и `cause = () => drv` без секрета в строке.

### Н-4 (низкий). Полный тип транзакции возвращается одним `as PgTransaction` через разрешённый импорт `drizzle-orm/pg-core`

- Где: `eslint.config.js:91-101` (`driverPackages` не содержит `drizzle-orm/pg-core`), `access.ts:230` (предел описан только как `as unknown as`).
- Воспроизведение (`types-probe.mts`, `tsc` без ошибок):
  ```ts
  import type { PgTransaction, PgQueryResultHKT } from 'drizzle-orm/pg-core';
  const full = tx as PgTransaction<PgQueryResultHKT>;
  await full.execute(String(text)); // строка → sql.raw
  ```
- Почему низкий: приведение видно в коде, литерал строки ESLint всё равно ловит.
- Как исправить: в блоке модулей `no-restricted-imports` для `drizzle-orm/pg-core` с `importNames: ['PgTransaction', 'PgDatabase', 'PgSession']`, и уточнить запись в «Известных пределах».

## На заметку (без пути эксплуатации в текущем коде)

1. Путь с `%`-кодом: `import … from '../../d%62/access.ts'` разрешается tsx и Node в `db/access.ts`, Т-4 его не видит. `tsc` такой путь не находит, поэтому нужен ещё `@ts-expect-error`. Закрывается запретом `%` в путях импорта модулей (`regex: '%'`).
2. `promise.then(ok, (e) => { throw new Error('…', { cause: e }) })` внутри работы правило `cause` не видит (ловит только `catch` и `.catch()`). Дописать в предел или в `catchPlace` добавить второй аргумент `.then`.
3. `require()` в `.cjs` модулей закрыт только общим `@typescript-eslint/no-require-imports`. Если это правило когда-то выключат, Т-4 для `.cjs` пропадёт. Записать в комментарий у `apiModuleFiles`.
4. Хук журнала в 2,5–5 раз удорожает запись очень большого объекта (раздел 5). Опасно только вместе с записью большого пользовательского объекта.
5. Работа, вернувшая сам `tx`, падает с `TransactionClosedError` после фиксации. Это ошибка удобства, не безопасности.
6. dev-зависимости: 9 средних в `npm audit` (раздел 6), в продукт не входят.

## Правила в критерии задач регистрации/входа и чатов

Для регистрации и входа (почта, пароль, токены ссылок):
1. Ошибку базы ловить только **снаружи** `withAccount`/`withoutAccount` и различать по `DatabaseError.code`/`constraint` (`23505` + имя ограничения → «почта занята»). Внутри работы `catch` с записью в журнал, с `cause`, с переносом полей ошибки запрещён (на ревью: искать `catch` внутри работы).
2. В журнал и в текст новых ошибок не идут `e.message`, `String(e)`, `` `${e}` ``, `e.detail`, `e.params`, `e.query` никакой ошибки из слоя данных. В журнал ошибка пишется только как `{ err: e }` с постоянным текстом.
3. Свой `setErrorHandler` в модулях не ставить; ответ об ошибке только с постоянным текстом (`error-handlers.ts`).
4. Пароль, хеш, токен подтверждения и сессии не кладутся в привязки `child()`/`setBindings` и в поля записей; если нужно поле, имя из `redactPaths` (`password`, `token`, `secret`) не глубже одного уровня. Тест: строка журнала регистрации, входа и подтверждения не содержит пароля, хеша и токена.
5. Схемы Zod тел запросов: у строк и массивов `.max()`; `ZodError` в журнал без входных значений (`reportInput` не включать). Тест: тело 1 МБ с массивом обрабатывается быстро.
6. В модулях без `as PgTransaction`, `as unknown as`, `Reflect.get(tx, …)`, `Object.setPrototypeOf`, `_prepare` (ревью; правила ESLint из Н-2 и Н-4).

Для чатов (Telegram, MAX, Битрикс24, amoCRM):
7. Текст сообщений посетителей и менеджеров в журнал не пишется (персональные данные), только номера чата и сообщения.
8. Секреты в адресах и заголовках: маска `streamWrite` сейчас знает только токен Telegram (`logger.ts`, `botTokenInUrl`). Перед первым запросом к Битрикс24 (секрет вебхука в пути `/rest/<id>/<секрет>/`), amoCRM (`Authorization: Bearer`) и MAX добавить маски и тест: ошибка `fetch` и ответ с ошибкой от каждого API не оставляют секрета в журнале.
9. Ответы чужих API и их ошибки в журнал только как код ответа и код ошибки, не тело целиком и не объект запроса (в нём адрес и заголовки).
10. Правила 1–3 действуют и для записи сообщений в базу: ошибка вставки сообщения ловится снаружи работы.
