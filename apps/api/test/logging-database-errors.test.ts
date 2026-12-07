import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DrizzleQueryError } from 'drizzle-orm';
import { users, withoutAccount } from '../src/db/index.ts';
import { buildApp } from '../src/app.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// Н-5 (docs/security/TASK-014.md, повторная проверка; TASK-016): внутри работы withAccount /
// withoutAccount ошибка базы приходит сырой, с почтой и хешем в тексте и полях. Если код
// обернёт её в свою ошибку через cause и ошибка дойдёт до журнала, pino по умолчанию
// склеивает тексты и стеки всех cause в запись. Свой сериализатор err в log-database-errors.ts
// вместо ошибки базы пишет только код SQLSTATE и имя ограничения.

const secretEmail = 'anna-secret@example.test';
const secretHash = '$argon2id$SECRET-HASH-VALUE';

// Похожа на ошибку драйвера pg: код, ограничение и подробности PostgreSQL с почтой.
function driverError(): Error {
  return Object.assign(new Error('duplicate key value violates unique constraint'), {
    code: '23505',
    constraint: 'users_email_unique',
    table: 'users',
    detail: `Key (email)=(${secretEmail}) already exists.`,
  });
}

// Как её отдаёт Drizzle внутри работы: текст запроса и параметры в message и полях.
function drizzleError(): DrizzleQueryError {
  return new DrizzleQueryError(
    'insert into "users" ("email", "password_hash") values ($1, $2)',
    [secretEmail, secretHash],
    driverError(),
  );
}

// Обернуть ошибку в свои ошибки через cause: depth раз.
function wrapped(error: Error, depth: number): Error {
  let current = error;
  for (let level = depth; level >= 1; level -= 1) {
    current = new Error(`уровень ${level}: не удалось создать пользователя`, { cause: current });
  }
  return current;
}

function expectNoSecrets(logs: LogCapture): void {
  const text = logs.text();
  expect(text).not.toContain(secretEmail);
  expect(text).not.toContain('SECRET-HASH-VALUE');
  expect(text).not.toContain('Key (');
  expect(text).not.toContain('Failed query');
  expect(text).not.toContain('insert into');
}

describe('журнал: ошибка базы в цепочке cause (Н-5)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  // Приложение, маршрут которого бросает данную ошибку; ошибка уходит в журнал уровня error.
  async function logThrown(error: unknown): Promise<LogCapture> {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/boom', async () => {
      throw error;
    });
    await app.inject({ method: 'GET', url: '/boom' });
    return logs;
  }

  it.each([1, 3])(
    'DrizzleQueryError на глубине %i: секрета нет, код и ограничение есть',
    async (depth) => {
      const logs = await logThrown(wrapped(drizzleError(), depth));

      expectNoSecrets(logs);
      expect(logs.text()).toContain('23505');
      expect(logs.text()).toContain('users_email_unique');
      // Свои обёртки остаются в журнале: по ним видно, где случился сбой.
      expect(logs.text()).toContain(`уровень ${depth}: не удалось создать пользователя`);
    },
  );

  it.each([1, 3])('ошибка драйвера с detail на глубине %i: секрета нет', async (depth) => {
    const logs = await logThrown(wrapped(driverError(), depth));

    expectNoSecrets(logs);
    expect(logs.text()).toContain('23505');
  });

  it('сама ошибка базы в записи (без обёртки): секрета нет', async () => {
    const logs = await logThrown(drizzleError());

    expectNoSecrets(logs);
    expect(logs.text()).toContain('users_email_unique');
  });

  it('ошибка с полями params или query, но без кода: секрета нет', async () => {
    const leaky = Object.assign(new Error(`запрос упал: ${secretEmail}`), {
      params: [secretEmail],
    });

    const logs = await logThrown(wrapped(leaky, 1));

    expectNoSecrets(logs);
  });

  it('ошибка базы среди errors у AggregateError: секрета нет', async () => {
    const logs = await logThrown(new AggregateError([drizzleError()], 'несколько сбоев'));

    expectNoSecrets(logs);
    expect(logs.text()).toContain('несколько сбоев');
  });

  it('DrizzleQueryError на глубине 10: секрета нет', async () => {
    const logs = await logThrown(wrapped(drizzleError(), 10));

    expectNoSecrets(logs);
    expect(logs.text()).toContain('уровень 10: не удалось создать пользователя');
  });

  it('ошибка базы в поле своей ошибки: секрета нет, код есть', async () => {
    const outer = Object.assign(new Error('сбой регистрации'), { original: drizzleError() });

    const logs = await logThrown(outer);

    expectNoSecrets(logs);
    expect(logs.text()).toContain('23505');
  });

  it('ошибка базы за Proxy: секрета нет', async () => {
    const logs = await logThrown(wrapped(new Proxy(drizzleError(), {}), 1));

    expectNoSecrets(logs);
  });

  // Замечание 1 reviewer (TASK-016, круг 1): свой разбор полей ошибки без учёта циклов
  // рос экспоненциально, и одна запись в журнал роняла процесс нехваткой памяти.
  it('ошибка с 8 полями-ссылками на саму себя пишется быстро', async () => {
    const looped = new Error('ошибка с циклами');
    for (let index = 0; index < 8; index += 1) {
      Object.assign(looped, { [`self${index}`]: looped });
    }

    const started = Date.now();
    const logs = await logThrown(looped);

    expect(Date.now() - started).toBeLessThan(1000);
    expect(logs.text()).toContain('ошибка с циклами');
  });

  // Замечание 2 reviewer: имя типа берётся из конструктора, как у pino.stdSerializers.err.
  it('своя ошибка пишется с именем своего класса', async () => {
    class EmailTakenError extends Error {}

    const logs = await logThrown(new EmailTakenError('почта занята'));

    expect(logs.text()).toContain('"type":"EmailTakenError"');
  });

  it('обычная ошибка с cause пишется как раньше: тексты и стек цепочки', async () => {
    const logs = await logThrown(new Error('внешняя', { cause: new Error('внутренняя') }));

    expect(logs.text()).toContain('внешняя: внутренняя');
    expect(logs.text()).toContain('caused by');
  });
});

// Замечание 6 reviewer: если текст записи не передан, pino сам берёт его из err.message
// (node_modules/pino/lib/proto.js, write), мимо сериализатора. У ошибки базы там запрос
// и параметры. Хук logMethod подставляет постоянный текст.
describe('журнал: ошибка базы без текста записи (замечание 6)', () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it.each([
    ['log.warn({ err: e })', (log: FastifyInstance['log']) => log.warn({ err: drizzleError() })],
    ['log.error(e)', (log: FastifyInstance['log']) => log.error(drizzleError())],
    ['log.error(ошибка драйвера)', (log: FastifyInstance['log']) => log.error(driverError())],
  ])('%s: почты нет в строке журнала', async (_name, write) => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    write(app.log);

    expect(logs.lines).toHaveLength(1);
    expectNoSecrets(logs);
    expect(logs.text()).toContain('"msg":"ошибка базы данных"');
  });

  // Н-3 (docs/security/TASK-016.md): причина в виде функции (стиль VError). pino вызывает
  // err.cause() сам и дописывает текст и стек результата к записи.
  it.each([
    ['DrizzleQueryError', drizzleError],
    ['ошибка драйвера', driverError],
  ])('cause функцией, которая отдаёт %s: секрета в журнале нет', async (_name, makeCause) => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    const error = Object.assign(new Error('обёртка'), { cause: () => makeCause() });

    app.log.error({ err: error }, 'сбой');
    app.log.error(error);

    expect(logs.lines).toHaveLength(2);
    expectNoSecrets(logs);
    expect(logs.text()).not.toContain('duplicate key');
    expect(logs.text()).toContain('обёртка');
  });

  it('текст передан: остаётся как есть', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });

    app.log.error({ err: drizzleError() }, 'не удалось создать пользователя');

    expectNoSecrets(logs);
    expect(logs.text()).toContain('"msg":"не удалось создать пользователя"');
  });
});

describe('журнал: настоящая ошибка базы, обёрнутая внутри работы (Н-5)', () => {
  let database: ProductTestDatabase;
  let app: FastifyInstance | undefined;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    await database.db.insert(users).values({ email: secretEmail, passwordHash: 'H' });
  });

  afterAll(async () => {
    await app?.close();
    await database.close();
  });

  it('повтор почты обёрнут через cause в работе withoutAccount: в журнале только код', async () => {
    const logs = captureLogs();
    app = buildApp({ logLevel: 'info', logStream: logs.stream });
    app.get('/register', async () =>
      withoutAccount(async (tx) => {
        try {
          await tx.insert(users).values({ email: secretEmail, passwordHash: secretHash });
        } catch (error) {
          // Именно так делать нельзя (требование 19 отчёта); тест проверяет страховку журнала.
          throw new Error('почта занята', { cause: error });
        }
      }),
    );

    await app.inject({ method: 'GET', url: '/register' });

    expectNoSecrets(logs);
    expect(logs.text()).toContain('почта занята');
    expect(logs.text()).toContain('23505');
  });
});
