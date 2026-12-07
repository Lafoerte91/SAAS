# Проверка безопасности TASK-018: закрытие Н-1…Н-4 из TASK-016, стабилизация теста запуска

- Дата: 2026-12-07
- Проверял: security
- Файлы: `apps/api/src/db/access.ts`, `apps/api/src/log-database-errors.ts`, `eslint.config.js`, `apps/api/test/server-start.test.ts`, тесты `db-transaction-guards`, `db-code-rules`, `logging-database-errors`, `tester-task-018`.
- Опыты (без сети и установки): `C:\Users\gavri\AppData\Local\Temp\claude\263099ec2456489e\1bf19e7f-4f1e-4430-b097-e3dfa3a839e3\scratchpad\sec018\` (`pg.mts`: путь сервера `pg.Pool` с заглушкой соединений, пул из одного соединения; `log.mts`: журнал через `loggerOptions`; `lint.mjs`: ESLint через `lintText` для файла в `src/modules`).
- В рабочей копии вместе с TASK-018 лежат незакоммиченные изменения TASK-016 и TASK-019 (`eslint.config.js` уже содержит запрет `drizzle-orm/pg-core/*` из TASK-019). Проверялось текущее состояние файлов.

## Вердикт

**Чисто.** Находок уровня «средний» и выше нет. Н-1…Н-4 закрыты по существу в объёме критериев. Новых путей изменение не открыло. Одна низкая находка (С18-1): тот же захват сырой транзакции, что в Н-1, остаётся через запись в общий прототип; требует намеренного кода в работе, относится к уже записанному пределу «изменение общих прототипов Drizzle». Рекомендую дописать её в известные пределы, отдельный круг не нужен.

## Что проверено

### Н-1: ловушки `setPrototypeOf` и `preventExtensions` (`access.ts:273-280`)

`pg.mts`, сервер (`pg.Pool`):

| Действие в работе | Результат |
|---|---|
| `Object.setPrototypeOf(tx, {})`, `tx.__proto__ = {}` | `TransactionInternalsError` |
| `Object.preventExtensions(tx)`, `Object.freeze(tx)` | `TransactionInternalsError`, `Object.isExtensible(tx)` после попытки `true` (объект не испорчен) |
| `Object.setPrototypeOf(tx.session, {})` | `TransactionInternalsError` |
| путь из отчёта TASK-016 (`setPrototypeOf(tx, Object.create(proto, { execute }))`) | бросает до подмены, сырой `tx` не утекает |
| подмена прототипа у точки сохранения `sp` (она не обёрнута `closable`) | `sp` захватывается, но его `session` обёрнутая: после работы `TransactionClosedError`, в чужую транзакцию запрос не уходит |

Ловушки не нарушают инварианты `Proxy`: цель расширяема, бросок из ловушки допустим. Drizzle сам `setPrototypeOf`/`preventExtensions` у `tx` и `session` не вызывает; обычные запросы, точки сохранения и откат проходят (тесты зелёные).

Остаток: С18-1 ниже.

### Н-2: `_prepare` и `session.transaction`

- ESLint (`eslint.config.js:50-72`): `q._prepare()` в модуле ловится; варианты `?.`, скобки, деструктуризация проверены тестами tester; соседние имена (`prepared`, `_prepared`) не задеты.
- `closableSession` (`access.ts:314-316, 328-332`): `tx.session.transaction(cb)` бросает `TransactionInternalsError`, `cb` не запускается. `Object.getPrototypeOf(tx.session).transaction.call(tx.session, cb)` тоже бросает: внутри `NodePgSession.transaction` читается `this.client`, а `this` это обёртка. Сохранённая в работе `session.transaction` после неё даёт `TransactionClosedError`.
- Точки сохранения не задеты: `NodePgTransaction.transaction` (`node_modules/drizzle-orm/node-postgres/session.js`) создаёт вложенную транзакцию на `this.session` (обёрнутой) и `session.transaction` не вызывает. Опыт: точка сохранения возвращает строку с номером аккаунта A.
- Новый путь функция `forbiddenSessionTransaction` не открывает: она ничего не принимает и всегда бросает.

### Н-3: `cause`-функция (`log-database-errors.ts:127-132`)

`log.mts`, секрет из `DrizzleQueryError` и ошибки драйвера:

| Запись | Результат |
|---|---|
| `log.error({ err: e }, 't')`, `e.cause = () => dz` | чисто |
| `log.error(e)`, `e.cause = () => drv` | чисто |
| `cause`-геттер, на втором чтении отдающий функцию или ошибку базы | чисто (копия читает поле один раз, pino читает копию) |
| ошибка с `cause`-функцией внутри простого объекта, в `errors` у `AggregateError`, вторым аргументом `%o` | чисто |

Копия журнала функцию не вызывает и не переносит, поэтому кода из `cause` запись не выполняет. Исходная ошибка не меняется. `pino-std-serializers/lib/err-helpers.js` вызывает функцию только в поле `cause`; других полей-функций, которые pino вызывает, нет.

### Н-4: типы Drizzle в модулях (`eslint.config.js:106-121, 167`)

`lint.mjs`, файл `apps/api/src/modules/accounts/probe.ts`:
- `import type { PgTransaction } from 'drizzle-orm/pg-core'`: ловится (общий запрет пути и отдельное правило с причиной Н-4);
- `drizzle-orm/pg-core/session`: ловится (`pg-core/*`, TASK-019);
- `import('drizzle-orm/pg-core')` в коде: ловится селектором.
- Не ловится тип-импорт `import('drizzle-orm/pg-core').PgTransaction` в позиции типа (узел `TSImportType`) и тип, описанный руками. Оба намеренные и записаны в пределах `access.ts:234-237` («тот же тип можно описать руками»). На заметку, п. 2.

Комментарий пределов в `access.ts:205-246` уточнён верно: одно `as PgTransaction`, `_prepare`, `session.transaction`, общие прототипы.

### Тест запуска (`apps/api/test/server-start.test.ts`)

Не стал ли тест пропускать настоящий сбой:
- запуски 1 и 2 проверяют `exitCode === 1` строго: зависший процесс снимается по пределу 60 с, `exitCode` остаётся `null`, тест падает; процесс, не упавший при плохих настройках, даёт код не 1;
- запуск 1 объединяет `PORT=abc` и `HOST` из пробелов и требует в `stderr` обе переменные; что каждая по отдельности роняет запуск, проверяет `config.test.ts` (`loadConfig`), ослабления нет;
- запуск 3 ждёт строку «Сервер запущен» с пределом и падает, если процесс завершился раньше; у `fetch` предел 10 с; процесс снимается в `finally`;
- проверка `203.0.113.1` без процесса: успешный `listen` даёт `null`, и `toBeInstanceOf(Error)` падает. Путь `catch → stderr → exit(1)` проверен запуском 2.
- Ложного успеха нет. Гонка за свободный порт (рекомендация 1 reviewer) даёт только ложное падение.
- Безопасность: дочерний процесс получает `process.env` теста; тест слушает только `127.0.0.1`, запросов во внешнюю сеть нет.

### Зависимости

TASK-018 пакетов не добавляла. `npm audit --omit=dev`: см. раздел «Прогоны».

## Находки

### С18-1 (низкий). Захват сырой транзакции через запись в общий прототип, без `setPrototypeOf`

- Где: `apps/api/src/db/access.ts:283-297` (`closable` не перехватывает `getPrototypeOf`), `:373` (`tx.execute(sql\`select 1\`)` на сыром `tx` после работы).
- Суть: Н-1 закрыл смену прототипа у обёртки, но `Object.getPrototypeOf(tx)` отдаёт настоящий общий прототип `NodePgTransaction.prototype`. Запись метода `execute` в него действует на сырой `tx`, и `runTransaction` вызывает подменённый метод с сырой транзакцией в `this`. Приведение типа не нужно (`Object.getPrototypeOf` даёт `any`), ESLint это не ловит (`lint.mjs`, случай `protoExec`).
- Воспроизведение (`sec018/pg.mts`, `pg.Pool`, одно соединение):
  ```ts
  await withAccount(A, async (tx) => {
    const proto = Object.getPrototypeOf(tx);
    proto.execute = function (q) { leaked = this; delete proto.execute;
      return Object.getPrototypeOf(proto).execute.call(this, q); };
  });
  // в работе аккаунта B:
  await leaked.execute(sql`select current_setting('app.account_id', true)`); // ДОШЁЛ, id аккаунта B
  ```
- Почему низкий: это намеренный код в работе, тот же класс, что уже записанный предел «изменение общих прототипов Drizzle» (`access.ts:241-243`, там пример через `session`). Случайной ошибкой так не написать.
- Как исправить (по выбору, в следующей задаче, трогающей `access.ts` или `eslint.config.js`):
  1. в известные пределы дописать пример через `Object.getPrototypeOf(tx).execute = …` (ничего не стоит);
  2. или ловушка `getPrototypeOf` в `forbiddenReflection`, которая бросает `TransactionInternalsError` (цель расширяема, инвариант это допускает; нужно проверить, что Drizzle не делает `instanceof` по `tx`), плюс правило ESLint в модулях на `Object.getPrototypeOf`, `Reflect.getPrototypeOf`, `__proto__`, `Object.setPrototypeOf`.

## На заметку (без пути эксплуатации в текущем коде)

1. `Object.setPrototypeOf(tx, …)` в модуле ESLint не ловит; закрывает только ловушка во время выполнения. Достаточно, правило не обязательно.
2. Тип-импорт `import('drizzle-orm/pg-core').PgTransaction` в позиции типа `no-restricted-imports` и селектор `ImportExpression` не видят. Намеренный обход, записан в пределе Н-4 («описать руками»). Закрывается селектором `TSImportType` в модулях, если понадобится.
3. Точка сохранения `sp` не обёрнута `closable`: отражение и смена прототипа у неё проходят. Утечки нет, потому что её `session` обёрнута (опыт выше). Если когда-нибудь `runTransaction` начнёт вызывать методы `sp`, это нужно пересмотреть.
4. `toJSON` у простого объекта с ошибкой базы в замыкании выводит её в журнал (записано в TASK-016, раздел 1); TASK-018 это не меняла.

## Прогоны

- `npx vitest run --project api` по файлам TASK-018 (`db-transaction-guards`, `db-code-rules`, `logging-database-errors`, `tester-task-018`, `tester-task-016-guards`, `server-start`): первый прогон 3 падения из 297, все в `server-start.test.ts` (187 с, машина была загружена параллельной работой; вывод обрезан, видна только ссылка на тест `203.0.113.1`, у которого предел по умолчанию 5 с); `server-start` отдельно 4/4 (74 с); повтор всего набора 297/297 (68 с). Ложного успеха нет, только ложное падение под нагрузкой; к безопасности не относится, передаю главной сессии как наблюдение (у теста `203.0.113.1` нет своего `timeout`).
- `npm audit --omit=dev`: 0 уязвимостей.
