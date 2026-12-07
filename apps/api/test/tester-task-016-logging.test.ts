import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pino, { type Logger } from 'pino';
import { parse } from 'pg-protocol';
import { DrizzleQueryError } from 'drizzle-orm';
import { loggerOptions } from '../src/logger.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester: TASK-016, журнал без ошибок базы (Н-5, замечания А и А2 reviewer).
// Проверяется поведение журнала с настройками сервера (loggerOptions): строка журнала
// не содержит почты, текста запроса и подробностей PostgreSQL, где бы ни лежала ошибка базы.

const secretEmail = 'tester-secret@example.test';

// Ошибка драйвера pg в том виде, в каком её делает сам pg: pg-protocol разбирает ответ
// сервера ErrorResponse (буква E) и заполняет поля. Сеть не нужна: ответ собран в памяти
// и подан в разборщик потоком.
function errorResponse(fields: Record<string, string>): Buffer {
  const body = Buffer.concat([
    ...Object.entries(fields).map(([type, value]) => Buffer.from(`${type}${value}\0`, 'utf8')),
    Buffer.from('\0'),
  ]);
  const header = Buffer.alloc(5);
  header.write('E', 0, 'ascii');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

async function parsedPgError(fields: Record<string, string>): Promise<Error> {
  let parsed: unknown;
  await parse(Readable.from([errorResponse(fields)]), (message) => {
    parsed = message;
  });
  if (!(parsed instanceof Error)) {
    throw new Error('pg-protocol не вернул ошибку');
  }
  return parsed;
}

// Повтор почты: секрет в detail, в message его нет; полей params и query у ошибки pg нет.
function pgUniqueViolation(): Promise<Error> {
  return parsedPgError({
    S: 'ERROR',
    C: '23505',
    M: 'duplicate key value violates unique constraint "users_email_unique"',
    D: `Key (email)=(${secretEmail}) already exists.`,
    s: 'public',
    t: 'users',
    n: 'users_email_unique',
  });
}

// Неверный uuid: секрет в message, поля D (detail) в ответе нет совсем.
function pgInvalidUuid(): Promise<Error> {
  return parsedPgError({
    S: 'ERROR',
    C: '22P02',
    M: `invalid input syntax for type uuid: "${secretEmail}"`,
  });
}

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

function makeLogger(): { log: Logger; logs: LogCapture } {
  const logs = captureLogs();
  const options = loggerOptions('trace', logs.stream);
  if (options === false) {
    throw new Error('журнал выключен');
  }
  return { log: pino(options, logs.stream), logs };
}

function call(log: Logger, method: string, args: unknown[]): void {
  const write: unknown = Reflect.get(log, method);
  if (typeof write !== 'function') {
    throw new Error(`нет метода ${method}`);
  }
  Reflect.apply(write, log, args);
}

function expectNoSecrets(logs: LogCapture): void {
  const text = logs.text();
  expect(text).not.toContain(secretEmail);
  expect(text).not.toContain('Key (');
  expect(text).not.toContain('insert into');
  expect(text).not.toContain('Failed query');
}

// Первый аргумент записи: строка, объект, ошибка, undefined, null.
const firstArguments: [string, () => unknown][] = [
  ['строка', () => 'сбой %s %j'],
  ['объект', () => ({ step: 'регистрация' })],
  ['ошибка', () => new Error('обёртка')],
  ['undefined', () => undefined],
  ['null', () => null],
];

// Ошибка базы: Drizzle и драйвер pg (оба вида, с detail и без).
const databaseErrors: [string, () => Promise<Error>][] = [
  ['DrizzleQueryError', () => Promise.resolve(drizzleError())],
  ['pg 23505 с detail', pgUniqueViolation],
  ['pg 22P02 без detail в ответе', pgInvalidUuid],
];

const methods = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

// Наборы аргументов: ошибка базы на первом, втором и третьем месте.
function argumentSets(error: Error): [string, unknown[]][] {
  const sets: [string, unknown[]][] = [
    ['[e]', [error]],
    ['[e, текст]', [error, 'текст']],
    ['[e, текст %s, x]', [error, 'текст %s', 'x']],
    ['[e, объект]', [error, { a: 1 }]],
    ['[e, undefined]', [error, undefined]],
    ['[e, null]', [error, null]],
    ['[e, ошибка]', [error, new Error('вторая')]],
    ['[{ err: e }]', [{ err: error }]],
  ];
  for (const [name, first] of firstArguments) {
    sets.push([`[${name}, e]`, [first(), error]]);
    sets.push([`[${name}, 'текст %j', e]`, [first(), 'текст %j', error]]);
    sets.push([`[${name}, 'текст %s', e]`, [first(), 'текст %s', error]]);
    sets.push([`[${name}, 'текст %o', e]`, [first(), 'текст %o', error]]);
    sets.push([`[${name}, 'текст %O', e]`, [first(), 'текст %O', error]]);
    sets.push([`[${name}, объект, e]`, [first(), { b: 2 }, error]]);
  }
  // Строка первым аргументом: ошибка третьей подставляется по второму знаку подстановки.
  sets.push(["['сбой %s %j', x, e]", ['сбой %s %j', 'x', error]]);
  sets.push(["['сбой %s %o', x, e]", ['сбой %s %o', 'x', error]]);
  return sets;
}

describe('tester: журнал, все виды вызова pino с ошибкой базы (TASK-016)', () => {
  it.each(databaseErrors)(
    '%s: на любом месте аргументов и любом уровне секрета нет',
    async (_name, makeError) => {
      const error = await makeError();
      const leaks: string[] = [];
      for (const method of methods) {
        for (const [setName, args] of argumentSets(error)) {
          const { log, logs } = makeLogger();
          call(log, method, args);
          const text = logs.text();
          if (
            logs.lines.length !== 1 ||
            text.includes(secretEmail) ||
            text.includes('insert into')
          ) {
            leaks.push(`${method} ${setName}`);
          }
        }
      }

      // Список, а не первая ошибка: при поломке видно все утёкшие виды вызова сразу.
      expect(leaks).toEqual([]);
    },
  );

  it('child-журнал: ошибка базы в записи (не в привязках) не уходит в журнал', () => {
    const { log, logs } = makeLogger();
    const child = log.child({ module: 'accounts' });

    child.error({ err: drizzleError() });
    child.error('сбой %j', drizzleError());
    child.warn({ a: 1 }, 'сбой %o', drizzleError());

    expect(logs.lines).toHaveLength(3);
    expectNoSecrets(logs);
  });

  it('исходные объекты после записи не изменены: очистка идёт по копии', () => {
    const { log } = makeLogger();
    const error = drizzleError();
    const data = { inner: error, list: [error] };
    const wrapper = Object.assign(new Error('обёртка', { cause: error }), { data });

    log.error({ err: wrapper, data }, 'текст');

    expect(wrapper.cause).toBe(error);
    expect(wrapper.data).toBe(data);
    expect(data.inner).toBe(error);
    expect(data.list[0]).toBe(error);
    expect(error.params).toEqual([secretEmail]);
  });
});

describe('tester: AggregateError с ошибкой базы (TASK-016)', () => {
  it.each([
    [
      '{ err: AggregateError([{ inner: e }]) }',
      () => ({ err: new AggregateError([{ inner: drizzleError() }], 'несколько сбоев') }),
    ],
    [
      '{ err: AggregateError([{ list: [ошибка драйвера] }]) }',
      () => ({ err: new AggregateError([{ list: [driverError()] }], 'несколько сбоев') }),
    ],
    [
      '{ err: ошибка с полем AggregateError([e]) }',
      () => ({
        err: Object.assign(new Error('сбой'), {
          group: new AggregateError([drizzleError()], 'группа'),
        }),
      }),
    ],
    [
      '{ err: AggregateError([AggregateError([e])]) }',
      () => ({
        err: new AggregateError([new AggregateError([drizzleError()], 'внутри')], 'снаружи'),
      }),
    ],
  ])('%s: секрета нет', (_name, record) => {
    const { log, logs } = makeLogger();

    log.error(record(), 'текст');

    expect(logs.lines).toHaveLength(1);
    expectNoSecrets(logs);
  });

  it('AggregateError первым аргументом (без err): секрета нет, текст сводки', () => {
    const { log, logs } = makeLogger();

    log.error(new AggregateError([{ inner: drizzleError() }], 'несколько сбоев'));

    expectNoSecrets(logs);
    expect(logs.text()).toContain('несколько сбоев');
  });
});

describe('tester: ошибка драйвера pg с detail, без params (TASK-016)', () => {
  it('pg 23505: вместо ошибки сводка с кодом и ограничением', async () => {
    const { log, logs } = makeLogger();

    log.error({ err: new Error('почта занята', { cause: await pgUniqueViolation() }) }, 'текст');

    expectNoSecrets(logs);
    expect(logs.text()).toContain('23505');
    expect(logs.text()).toContain('users_email_unique');
  });

  it('pg 22P02 (секрет в message, D в ответе нет): секрета нет, код есть', async () => {
    const { log, logs } = makeLogger();

    log.error({ err: new Error('сбой', { cause: await pgInvalidUuid() }) }, 'текст');

    expectNoSecrets(logs);
    expect(logs.text()).toContain('22P02');
  });

  it('pg 23505 первым аргументом без текста: текст записи постоянный', async () => {
    const { log, logs } = makeLogger();

    log.error(await pgUniqueViolation());

    expectNoSecrets(logs);
    expect(logs.text()).toContain('"msg":"ошибка базы данных"');
  });
});

describe('tester: настоящие ошибки PGlite (TASK-016)', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    await database.client.query(`insert into users (email, password_hash) values ($1, 'H')`, [
      secretEmail,
    ]);
  });

  afterAll(async () => {
    await database.close();
  });

  async function pgliteError(query: string, params: unknown[]): Promise<Error> {
    const outcome: unknown = await database.client.query(query, params).then(
      () => null,
      (error: unknown) => error,
    );
    if (!(outcome instanceof Error)) {
      throw new Error('запрос не упал');
    }
    return outcome;
  }

  it.each([
    [
      '23505 повтор почты',
      `insert into users (email, password_hash) values ($1, 'H')`,
      [secretEmail],
    ],
    ['22P02 неверный uuid', 'select $1::uuid', [secretEmail]],
  ])('%s: в cause, в поле, вторым аргументом: секрета нет', async (_name, query, params) => {
    const error = await pgliteError(query, params);
    const { log, logs } = makeLogger();

    log.error({ err: new Error('обёртка', { cause: error }) }, 'текст');
    log.error({ data: { inner: error } }, 'текст');
    log.error('сбой %j', error);
    log.error(error);

    expect(logs.lines).toHaveLength(4);
    expectNoSecrets(logs);
  });
});

describe('tester: предел глубины 100 (TASK-016)', () => {
  const mark = '[слишком глубоко]';

  // Значение на глубине depth: столько уровней вложения от аргумента записи.
  function nestedObjects(value: unknown, depth: number): unknown {
    let current = value;
    for (let level = 0; level < depth; level += 1) {
      current = { next: current };
    }
    return current;
  }

  function nestedArrays(value: unknown, depth: number): unknown {
    let current = value;
    for (let level = 0; level < depth; level += 1) {
      current = [current];
    }
    return current;
  }

  it.each([
    ['объектов', nestedObjects],
    ['массивов', nestedArrays],
  ])('вложение %s: на глубине 100 значение есть, на 101 метка', (_name, nest) => {
    const shallow = makeLogger();
    const deep = makeLogger();

    // Глубина 100: аргумент { v } (0), v (1), ... значение (100).
    shallow.log.info({ v: nest('значение-100', 99) });
    deep.log.info({ v: nest('значение-101', 100) });

    expect(shallow.logs.text()).toContain('значение-100');
    expect(shallow.logs.text()).not.toContain(mark);
    expect(deep.logs.text()).not.toContain('значение-101');
    expect(deep.logs.text()).toContain(mark);
  });

  it('ошибка базы на глубине 100: сводка; на глубине 101: метка, секрета нет', () => {
    const at100 = makeLogger();
    const at101 = makeLogger();

    at100.log.info({ v: nestedObjects(drizzleError(), 99) }, 'текст');
    at101.log.info({ v: nestedObjects(drizzleError(), 100) }, 'текст');

    expectNoSecrets(at100.logs);
    expect(at100.logs.text()).toContain('23505');
    expectNoSecrets(at101.logs);
    expect(at101.logs.text()).toContain(mark);
    expect(at101.logs.text()).not.toContain('23505');
  });
});
