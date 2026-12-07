import { DrizzleQueryError } from 'drizzle-orm';
import pino, { type LogFn, type Logger } from 'pino';

// Ошибки базы в журнале (Н-5, docs/security/TASK-014.md, повторная проверка; TASK-016).
// Подключаются в logger.ts: хук logMethod и сериализатор err.
// В тексте и полях ошибки базы запрос и параметры (почта, хеш пароля), в detail подробности
// PostgreSQL. Обёрнутую через cause ошибку pino склеил бы в запись целиком. Поэтому ошибка
// копируется, ошибка базы на любом месте копии (cause, errors, поле) заменяется сводкой
// с кодом SQLSTATE и именем ограничения, а копию разбирает стандартный pino.stdSerializers.err
// (pino-std-serializers/lib/err.js: сам учитывает циклы, имя типа берёт из конструктора).

const sqlStatePattern = /^[0-9A-Z]{5}$/;

// Объект со строковым message. Так же решает pino (isErrorLike в err-helpers.js),
// поэтому защитник обещает Error: дальше объект идёт в pino.
function isErrorLike(value: unknown): value is Error {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'message') === 'string'
  );
}

// Ошибка базы: DrizzleQueryError или ошибка (объект с message) с полями, где бывают значения
// запроса: params и query (Drizzle), detail (pg, PGlite). Почему только ошибка: простой объект
// записи вида { query: 'поиск', params: { id } } к базе не относится, его не трогаем.
function isDatabaseError(value: unknown): value is object {
  return (
    value instanceof DrizzleQueryError ||
    (isErrorLike(value) && ('params' in value || 'query' in value || 'detail' in value))
  );
}

function stringField(value: unknown, field: string): string | undefined {
  const fieldValue: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, field) : undefined;
  return typeof fieldValue === 'string' ? fieldValue : undefined;
}

// Сводка вместо ошибки базы. Не путать с DatabaseError из db/access.ts: та бросается коду,
// эта только для журнала. Имя класса попадает в type записи (pino берёт имя конструктора);
// message и stack нужны, чтобы pino считал сводку ошибкой и вписал её в текст цепочки cause.
// Код и ограничение у DrizzleQueryError лежат в ошибке драйвера (cause), у драйвера в ней самой.
class DatabaseError {
  code: string | undefined;
  constraint: string | undefined;
  message: string;
  stack: string;
  constructor(error: object) {
    const source: unknown = error instanceof DrizzleQueryError ? error.cause : error;
    const code = stringField(source, 'code');
    this.code = code !== undefined && sqlStatePattern.test(code) ? code : undefined;
    this.constraint = stringField(source, 'constraint');
    this.message = `DatabaseError (код ${this.code ?? 'нет'}, ограничение ${this.constraint ?? 'нет'})`;
    this.stack = this.message;
  }
}

// Простой объект ({ ... } или Object.create(null)): в него очистка заходит (массивы
// разбираются отдельно, до этой проверки). Объекты своих классов, Map, Set, Date, Buffer,
// запрос Fastify пишутся как есть: у них свои правила записи. Предел: ошибку базы не класть
// в поля своих классов, Map и Set, если объект может попасть в журнал.
function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Сколько уровней вложенности разбирать. Почему предел: разбор идёт вызовом функции на каждый
// уровень, и на десятках тысяч уровней кончился бы стек вызовов (RangeError), а запись
// в журнал не должна бросать. Глубже предела вместо значения пишется постоянная метка.
const maxDepth = 100;
const tooDeepMark = '[слишком глубоко]';

// Копия значения, в которой ошибка базы на любом месте заменена сводкой. Исходник не меняется
// (он может быть заморожен или нужен коду дальше). Копируются ошибки, простые объекты и массивы.
// copies: готовые копии. Почему: объект может ссылаться на самого себя, и без этого копирование
// не закончилось бы (замечание 1 reviewer); с ним цикл в копии остаётся циклом.
function withoutDatabaseErrors(value: unknown, copies: Map<object, object>, depth = 0): unknown {
  if (depth > maxDepth) {
    return tooDeepMark;
  }
  if (isDatabaseError(value)) {
    return new DatabaseError(value);
  }
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const done = copies.get(value);
  if (done !== undefined) {
    return done;
  }
  if (isErrorLike(value)) {
    return copyError(value, copies, depth);
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    copies.set(value, copy);
    for (const item of value) {
      copy.push(withoutDatabaseErrors(item, copies, depth + 1));
    }
    return copy;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const copy = {};
  Object.setPrototypeOf(copy, Object.getPrototypeOf(value));
  copies.set(value, copy);
  for (const key of Object.keys(value)) {
    setField(copy, key, withoutDatabaseErrors(Reflect.get(value, key), copies, depth + 1), true);
  }
  return copy;
}

// Копия ошибки: тот же прототип (pino берёт имя типа из конструктора), и только то, что
// читает pino: перечислимые поля и неперечислимые message, stack, cause, errors (в копии
// тоже неперечислимые, иначе pino записал бы их ещё раз отдельными полями).
function copyError(error: Error, copies: Map<object, object>, depth: number): object {
  const copy = {};
  Object.setPrototypeOf(copy, Object.getPrototypeOf(error));
  copies.set(error, copy);
  // Set, а не массив: проверка «перечислимое ли поле» не должна тормозить на 10 000 полей.
  const enumerableKeys = new Set<string>();
  for (const key in error) {
    enumerableKeys.add(key);
  }
  for (const key of new Set([...enumerableKeys, 'message', 'stack', 'cause', 'errors'])) {
    const value: unknown = Reflect.get(error, key);
    // Н-3 (TASK-018): причину в виде функции (стиль VError) pino вызывает сам и дописывает
    // текст и стек результата к записи, а результат может быть ошибкой базы. Очистка функцию
    // не разбирает, поэтому в копию такая причина не переносится.
    const skipped = key === 'cause' && typeof value === 'function';
    const safe = skipped ? undefined : withoutDatabaseErrors(value, copies, depth + 1);
    setField(copy, key, safe, enumerableKeys.has(key));
  }
  return copy;
}

// Поле копии через defineProperty, а не присваивание. Почему: присваивание поля с именем
// __proto__ сменило бы прототип копии вместо того, чтобы записать поле.
function setField(copy: object, key: string, value: unknown, enumerable: boolean): void {
  Object.defineProperty(copy, key, { value, enumerable, writable: true, configurable: true });
}

// Не-ошибку (строка, null, объект без message) pino вернул бы как есть, а типы Fastify
// требуют от сериализатора err запись { type, message, stack }.
export function serializeError(value: unknown) {
  const safe = withoutDatabaseErrors(value, new Map());
  if (isErrorLike(safe)) {
    return pino.stdSerializers.err(safe);
  }
  const message = typeof safe === 'object' ? '' : String(safe);
  return { type: safe === null ? 'null' : typeof safe, message, stack: '' };
}

// Хук pino: получает аргументы каждого вызова log.error(...), log.info(...) и т. п. до записи
// (pino/lib/tools.js, genLog) и передаёт их дальше в method. streamWrite (маска токенов)
// работает позже, с готовой строкой, и этому не мешает.
// 1. Ошибка базы первым аргументом оборачивается в { err }, как это сделал бы сам pino
//    для Error (proto.js, write): тогда её разбирает сериализатор err, а не пишет pino полями.
// 2. Все аргументы очищаются от ошибок базы (замечания А и А2 reviewer): сериализатор err видит
//    только поле err, а ошибка бывает под другим ключом ({ error: e }), в простом объекте,
//    вторым аргументом (pino подставляет его в текст по %s, %j или пишет в msg целиком).
// 3. Без текста записи pino берёт его из err.message мимо сериализатора (proto.js, write),
//    а у ошибки базы там запрос и параметры (замечание 6 reviewer). Тогда текст постоянный.
// Известные пределы (хук их не видит, ловит ревью):
// - привязки child({ ... }) и setBindings(...) пишутся мимо хука: ошибки класть только в саму
//   запись, не в привязки;
// - текст, собранный кодом из ошибки: log.error({ err: e }, e.message) или `сбой: ${e}`;
// - defaultErrorLog Fastify пишет error.message текстом записи
//   (node_modules/fastify/lib/log-controller.js), а текст хук не трогает: свой setErrorHandler,
//   перебрасывающий ошибку, недопустим (наш обработчик в error-handlers.ts);
// - toJSON у объекта записи: pino вызывает его сам, хук видит объект до этого;
// - ошибкой базы считается только объект со строковым message (см. isDatabaseError):
//   простой объект { detail } или Error с message не строкой пишутся как есть.
export function hideDatabaseErrors(this: Logger, args: Parameters<LogFn>, method: LogFn): void {
  const copies = new Map<object, object>();
  const [original, message] = args;
  const first = isDatabaseError(original) ? { err: original } : original;
  // Поле err читается только у объекта: у других значений (число, строка) его нет.
  const err: unknown =
    typeof first === 'object' && first !== null ? Reflect.get(first, 'err') : undefined;
  const needsText = message === undefined && isDatabaseError(err);
  // Строки (текст записи) очистка не меняет, поэтому чистятся все аргументы подряд.
  const safeArgs = [first, ...args.slice(1)].map((arg: unknown) =>
    withoutDatabaseErrors(arg, copies),
  );
  if (needsText) {
    safeArgs[1] = 'ошибка базы данных';
  }
  // Reflect.apply, а не method.apply: после очистки второй аргумент уже не обязательно строка,
  // а типы pino для method ждут строку. Число аргументов сохраняется: pino по-разному читает
  // log.info(null) и log.info(null, x).
  Reflect.apply(method, this, safeArgs);
}
