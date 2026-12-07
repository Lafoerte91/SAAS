import { describe, expect, it } from 'vitest';
import pino, { type Logger } from 'pino';
import { DrizzleQueryError } from 'drizzle-orm';
import { loggerOptions } from '../src/logger.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';

// Замечание А reviewer (TASK-016, круг 2): сериализатор стоит только на ключе err и не заходит
// в простые объекты. Ошибка базы под другим ключом записи ({ error: e }) или в простом объекте
// внутри поля ошибки ({ data: { inner: e } }) уходила в журнал целиком: запрос, параметры, detail.
// Хук logMethod в log-database-errors.ts очищает все поля записи.

const secretEmail = 'anna-secret@example.test';

function driverError(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
    constraint: 'users_email_unique',
    detail: `Key (email)=(${secretEmail}) already exists.`,
  });
}

function drizzleError(): DrizzleQueryError {
  return new DrizzleQueryError(
    'insert into "users" ("email") values ($1)',
    [secretEmail],
    driverError(),
  );
}

// Журнал с настройками сервера (loggerOptions). withHook: false убирает только хук logMethod,
// чтобы сравнить запись с ним и без него.
function makeLogger(withHook = true): { log: Logger; logs: LogCapture } {
  const logs = captureLogs();
  const options = loggerOptions('info', logs.stream);
  if (options === false) {
    throw new Error('журнал выключен');
  }
  const { hooks, ...rest } = options;
  const usedHooks = withHook ? hooks : { streamWrite: hooks.streamWrite };
  return { log: pino({ ...rest, hooks: usedHooks }, logs.stream), logs };
}

// Вызов log.info с произвольными аргументами (типы pino разрешают не всякий набор).
function logInfo(log: Logger, args: unknown[]): void {
  Reflect.apply(log.info, log, args);
}

function expectNoSecrets(logs: LogCapture): void {
  expect(logs.text()).not.toContain(secretEmail);
  expect(logs.text()).not.toContain('Key (');
  expect(logs.text()).not.toContain('insert into');
}

describe('журнал: ошибка базы в любом поле записи (замечание А)', () => {
  it.each([
    ['{ error: e }', () => [{ error: drizzleError() }]],
    ['{ e: ошибка драйвера }', () => [{ e: driverError() }]],
    ['{ message, cause: e }', () => [{ message: 'обёртка', cause: drizzleError() }]],
    [
      '{ err: ошибка с { data: { inner: e } } }',
      () => [{ err: Object.assign(new Error('w'), { data: { inner: drizzleError() } }) }],
    ],
    [
      '{ err: ошибка с { data: [{ inner: e }] } }',
      () => [{ err: Object.assign(new Error('w'), { data: [{ inner: drizzleError() }] }) }],
    ],
    ['{ list: [e] } с текстом', () => [{ list: [drizzleError()] }, 'текст']],
    ['e в параметре подстановки %j', () => [{}, 'сбой %j', drizzleError()]],
    // Замечание А2 reviewer (круг 3): второй аргумент pino читает как параметр подстановки
    // (первый строка или undefined) или пишет в msg целиком (первый объект, второй не строка).
    ["['сбой %s', e]", () => ['сбой %s', drizzleError()]],
    ["['сбой %j', ошибка драйвера]", () => ['сбой %j', driverError()]],
    ['[undefined, e]', () => [undefined, drizzleError()]],
    ['[{ a: 1 }, e]', () => [{ a: 1 }, drizzleError()]],
  ])('%s: секрета нет', (_name, args) => {
    const { log, logs } = makeLogger();

    logInfo(log, args());

    expect(logs.lines).toHaveLength(1);
    expectNoSecrets(logs);
  });

  it('вместо ошибки базы в поле записывается сводка с кодом', () => {
    const { log, logs } = makeLogger();

    log.info({ error: drizzleError() }, 'текст');

    expect(logs.text()).toContain('"code":"23505"');
    expect(logs.text()).toContain('users_email_unique');
  });

  it('объект с циклом, замороженный и без прототипа: секрета нет, исходник не изменён', () => {
    const { log, logs } = makeLogger();
    const looped: Record<string, unknown> = { inner: drizzleError() };
    looped.self = looped;
    const frozen = Object.freeze({ inner: drizzleError() });
    const bare: Record<string, unknown> = Object.create(null);
    bare.inner = driverError();

    log.info({ looped, frozen, bare }, 'текст');

    expect(logs.lines).toHaveLength(1);
    expectNoSecrets(logs);
    // Очистка работает с копией: объекты кода не меняются.
    expect(looped.inner).toBeInstanceOf(DrizzleQueryError);
    expect(frozen.inner).toBeInstanceOf(DrizzleQueryError);
  });

  // Без предела глубины разбор 20 000 вложенных объектов падал бы с RangeError (стек вызовов).
  it.each([
    ['объектов', (inner: unknown) => ({ next: inner })],
    ['ошибок в cause', (inner: unknown) => new Error('звено', { cause: inner })],
  ])('20 000 уровней вложенных %s: запись не бросает, секрета нет', (_name, wrap) => {
    const { log, logs } = makeLogger();
    let deep: unknown = drizzleError();
    for (let level = 0; level < 20_000; level += 1) {
      deep = wrap(deep);
    }

    expect(() => log.info({ deep }, 'текст')).not.toThrow();
    expect(logs.lines).toHaveLength(1);
    expectNoSecrets(logs);
  });

  it('объект и ошибка с 10 000 полей пишутся быстро', () => {
    const { log, logs } = makeLogger();
    const big: Record<string, unknown> = { inner: drizzleError() };
    const bigError = new Error('большая');
    for (let index = 0; index < 10_000; index += 1) {
      big[`field${index}`] = index;
      Object.assign(bigError, { [`field${index}`]: index });
    }

    const started = Date.now();
    log.info({ big, err: bigError }, 'текст');

    expect(Date.now() - started).toBeLessThan(1000);
    expectNoSecrets(logs);
  });
});

// Записи без ошибок базы с хуком и без него одинаковы (18 видов вызова, как в опыте reviewer).
describe('журнал: хук не меняет записи без ошибок базы', () => {
  const plain = new Error('обычная');
  const withCause = new TypeError('t', { cause: new Error('c') });
  const calls: [string, unknown[]][] = [
    ['текст', ['привет']],
    ['подстановка', ['a %s %d', 'x', 3]],
    ['объект', [{ a: 1 }]],
    ['объект и текст', [{ a: 1 }, 't']],
    ['объект и подстановка', [{ a: 1, nested: { b: [1, { c: 2 }] } }, 'a %j', { b: 2 }]],
    ['без аргументов', []],
    ['null', [null]],
    ['undefined и текст', [undefined, 'x']],
    ['число', [5]],
    ['ошибка', [plain]],
    ['ошибка и текст', [plain, 'txt']],
    ['{ err }', [{ err: withCause }]],
    ['{ err } и подстановка', [{ err: withCause }, 'txt %s', 'q']],
    ['{ msg }', [{ msg: 'inobj' }]],
    ['{ err: null }', [{ err: null }]],
    ['{ err: строка }', [{ err: 'str' }]],
    ['{ query, params } без ошибки', [{ query: 'поиск', params: { id: 1 } }]],
    ['дата и массив', [{ at: new Date(0), list: ['a', 1, null] }]],
  ];

  // Время записи и стек ошибки (в нём номера строк вызова) у двух журналов разные.
  function comparable(line: string): unknown {
    const record: unknown = JSON.parse(line.replace(/"time":\d+,/, ''));
    if (typeof record === 'object' && record !== null && 'err' in record) {
      const err: unknown = record.err;
      if (typeof err === 'object' && err !== null) {
        Reflect.deleteProperty(err, 'stack');
      }
    }
    return record;
  }

  it.each(calls)('%s', (_name, args) => {
    const hooked = makeLogger(true);
    const bare = makeLogger(false);

    logInfo(hooked.log, args);
    logInfo(bare.log, args);

    expect(hooked.logs.lines.map(comparable)).toEqual(bare.logs.lines.map(comparable));
  });
});
