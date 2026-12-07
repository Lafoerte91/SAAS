import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { accounts, withAccount, withoutAccount, type Transaction } from '../src/db/index.ts';
import { TransactionClosedError, TransactionInternalsError } from '../src/db/access.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester: TASK-016, охрана транзакции (Н-6, замечание 3 reviewer).
// Каждый путь обхода обёртки из Н-6 (docs/security/TASK-014.md) проверяется и во время работы,
// и на сохранённом объекте после её конца. Методы session, которыми пользуется Drizzle
// (pg-core/session.js, pglite/session.js, node-postgres/session.js: prepareQuery, execute,
// all, count, transaction), работают во время работы и после её конца не доходят до базы.

const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

// Как обходят типы Drizzle, где session и client не видны.
type Session = {
  client: unknown;
  prepareQuery(
    query: { sql: string; params: unknown[] },
    fields: undefined,
    name: undefined,
    isResponseInArrayMode: boolean,
  ): { execute(): Promise<unknown>; all(): Promise<unknown> };
  execute(query: unknown): Promise<unknown>;
  all(query: unknown): Promise<unknown>;
  count(query: unknown): Promise<number>;
  transaction(work: (tx: unknown) => Promise<unknown>): Promise<unknown>;
};
type Internals = { session: Session };

function internals(tx: Transaction): Internals {
  return tx as unknown as Internals;
}

// Ошибка, которую бросило действие (синхронно или отказом обещания); null, если не бросило.
async function errorOf(action: () => unknown): Promise<unknown> {
  try {
    await action();
    return null;
  } catch (error) {
    return error;
  }
}

// Пути из Н-6: отражение и приведение типа к внутренним полям.
// Во время работы каждый бросает TransactionInternalsError.
const paths: [string, (tx: Transaction) => unknown][] = [
  [
    'Object.getOwnPropertyDescriptor(tx, "session")',
    (tx) => Object.getOwnPropertyDescriptor(tx, 'session'),
  ],
  [
    'Object.getOwnPropertyDescriptor(tx, "session")?.value',
    (tx) => Object.getOwnPropertyDescriptor(tx, 'session')?.value,
  ],
  ['Object.getOwnPropertyDescriptors(tx)', (tx) => Object.getOwnPropertyDescriptors(tx)],
  ['Object.keys(tx)', (tx) => Object.keys(tx)],
  ['Object.values(tx)', (tx) => Object.values(tx)],
  ['Object.entries(tx)', (tx) => Object.entries(tx)],
  ['{ ...tx }', (tx) => ({ ...tx })],
  ['Object.assign({}, tx)', (tx) => Object.assign({}, tx)],
  ['JSON.stringify(tx)', (tx) => JSON.stringify(tx)],
  [
    'Object.defineProperty(tx, "session", …)',
    (tx) => Object.defineProperty(tx, 'session', { value: {} }),
  ],
  ['Reflect.defineProperty(tx, …)', (tx) => Reflect.defineProperty(tx, 'extra', { value: 1 })],
  ['tx.session = …', (tx) => Reflect.set(tx, 'session', {})],
  ['tx.extra = …', (tx) => Reflect.set(tx, 'extra', 1)],
  ['delete tx.session', (tx) => Reflect.deleteProperty(tx, 'session')],
  ['(tx as …).session.client', (tx) => internals(tx).session.client],
  ['Reflect.get(session, "client")', (tx) => Reflect.get(internals(tx).session, 'client')],
  [
    'Object.getOwnPropertyDescriptor(session, "client")',
    (tx) => Object.getOwnPropertyDescriptor(internals(tx).session, 'client'),
  ],
  [
    'Object.getOwnPropertyDescriptors(session)',
    (tx) => Object.getOwnPropertyDescriptors(internals(tx).session),
  ],
  ['{ ...session }', (tx) => ({ ...internals(tx).session })],
  [
    'Object.defineProperty(session, "client", …)',
    (tx) => Object.defineProperty(internals(tx).session, 'client', { value: 1 }),
  ],
  ['session.client = …', (tx) => Reflect.set(internals(tx).session, 'client', 1)],
  ['delete session.client', (tx) => Reflect.deleteProperty(internals(tx).session, 'client')],
];

describe('tester: охрана транзакции, пути Н-6 и методы session (TASK-016)', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    await database.db.insert(accounts).values({ id: accountA, name: 'Аккаунт A' });
  });

  afterAll(async () => {
    await database.close();
  });

  function ownQueriesSince(start: number): string[] {
    return database.queries.slice(start).map((query) => query.sql);
  }

  describe('пути Н-6 во время работы', () => {
    it.each(paths)('%s: TransactionInternalsError', async (_name, path) => {
      const error = await withAccount(accountA, async (tx) => errorOf(() => path(tx)));

      expect(error).toBeInstanceOf(TransactionInternalsError);
    });

    it('после попыток работа продолжается: запрос через tx проходит', async () => {
      const names = await withAccount(accountA, async (tx) => {
        for (const [, path] of paths) {
          await errorOf(() => path(tx));
        }
        return tx.select({ name: accounts.name }).from(accounts);
      });

      expect(names).toEqual([{ name: 'Аккаунт A' }]);
    });
  });

  describe('пути Н-6 на объекте tx после конца работы', () => {
    it.each(paths)('%s: бросает ошибку охраны', async (_name, path) => {
      let saved: Transaction | undefined;
      await withAccount(accountA, async (tx) => {
        saved = tx;
      });
      if (saved === undefined) {
        throw new Error('работа не выполнилась');
      }
      const closed = saved;

      const error = await errorOf(() => path(closed));

      // Отражение бросает TransactionInternalsError всегда; обычное чтение поля после конца
      // работы бросает TransactionClosedError. Важно, что сырой объект не отдан.
      expect(
        error instanceof TransactionInternalsError || error instanceof TransactionClosedError,
      ).toBe(true);
    });
  });

  describe('пути Н-6 на session, сохранённой во время работы', () => {
    it.each([
      ['session.client', (session: Session) => session.client],
      ['Reflect.get(session, "client")', (session: Session) => Reflect.get(session, 'client')],
      ['session.dialect (обычное поле)', (session: Session) => Reflect.get(session, 'dialect')],
      [
        'Object.getOwnPropertyDescriptor(session, "client")',
        (session: Session) => Object.getOwnPropertyDescriptor(session, 'client'),
      ],
      [
        'Object.getOwnPropertyDescriptors(session)',
        (session: Session) => Object.getOwnPropertyDescriptors(session),
      ],
      ['{ ...session }', (session: Session) => ({ ...session })],
      [
        'Object.defineProperty(session, "client", …)',
        (session: Session) => Object.defineProperty(session, 'client', { value: 1 }),
      ],
      ['session.client = …', (session: Session) => Reflect.set(session, 'client', 1)],
      ['delete session.client', (session: Session) => Reflect.deleteProperty(session, 'client')],
    ])('после конца работы %s: бросает ошибку охраны', async (_name, path) => {
      // В объекте: сама session как результат работы читалась бы (then) уже после её конца.
      const { session } = await withAccount(accountA, async (tx) => ({
        session: internals(tx).session,
      }));

      const error = await errorOf(() => path(session));

      expect(
        error instanceof TransactionInternalsError || error instanceof TransactionClosedError,
      ).toBe(true);
    });
  });

  describe('методы session, которыми пользуется Drizzle', () => {
    it('во время работы execute, all, count, prepareQuery работают (this у метода верный)', async () => {
      const result = await withAccount(accountA, async (tx) => {
        const { session } = internals(tx);
        return {
          execute: await session.execute(sql`select 'via-execute' as v`),
          all: await session.all(sql`select 'via-all' as v`),
          count: await session.count(sql`select count(*)::int as count from accounts`),
          prepared: await session
            .prepareQuery(
              { sql: `select 'via-prepare' as v`, params: [] },
              undefined,
              undefined,
              false,
            )
            .execute(),
        };
      });

      expect(JSON.stringify(result.execute)).toContain('via-execute');
      expect(JSON.stringify(result.all)).toContain('via-all');
      expect(result.count).toBe(1);
      expect(JSON.stringify(result.prepared)).toContain('via-prepare');
    });

    it('во время работы методы tx поверх session работают: $count, execute, точка сохранения', async () => {
      const result = await withAccount(accountA, async (tx) => ({
        count: await tx.$count(accounts),
        rows: await tx.execute<{ v: string }>(sql`select 'via-tx-execute' as v`),
        nested: await tx.transaction((savepoint) => savepoint.$count(accounts)),
      }));

      expect(result.count).toBe(1);
      expect(JSON.stringify(result.rows)).toContain('via-tx-execute');
      expect(result.nested).toBe(1);
    });

    it.each([
      ['execute', (session: Session) => session.execute(sql`select 'saved-marker-execute'`)],
      ['all', (session: Session) => session.all(sql`select 'saved-marker-all'`)],
      [
        'count',
        (session: Session) => session.count(sql`select count(*) as count, 'saved-marker-count'`),
      ],
      [
        'prepareQuery',
        (session: Session) =>
          session
            .prepareQuery(
              { sql: `select 'saved-marker-prepare'`, params: [] },
              undefined,
              undefined,
              false,
            )
            .execute(),
      ],
      [
        'transaction',
        (session: Session) =>
          session.transaction(async () => {
            throw new Error('работа saved-marker-transaction не должна запуститься');
          }),
      ],
    ])(
      'метод %s, сохранённый в работе, после её конца: TransactionClosedError, в базу не ушёл',
      async (method, run) => {
        const start = database.queries.length;
        // Сохраняется сам метод (без объекта session), как const run = session.execute.
        const saved = await withAccount(accountA, async (tx) => {
          const value: unknown = Reflect.get(internals(tx).session, method);
          if (typeof value !== 'function') {
            throw new Error(`у session нет метода ${method}`);
          }
          return value;
        });
        const detached = new Proxy(
          {},
          { get: (_target, property) => (property === method ? saved : undefined) },
        ) as Session;

        const error = await errorOf(() => run(detached));

        expect(error).toBeInstanceOf(TransactionClosedError);
        expect(ownQueriesSince(start).some((text) => text.includes('saved-marker'))).toBe(false);
      },
    );

    it.each([
      ['$count', (tx: Transaction) => ({ lazy: tx.$count(accounts) })],
      ['execute', (tx: Transaction) => ({ lazy: tx.execute(sql`select 'lazy-marker'`) })],
      [
        'insert',
        (tx: Transaction) => ({ lazy: tx.insert(accounts).values({ name: 'lazy-marker' }) }),
      ],
      ['update', (tx: Transaction) => ({ lazy: tx.update(accounts).set({ name: 'lazy-marker' }) })],
      ['delete', (tx: Transaction) => ({ lazy: tx.delete(accounts) })],
    ])(
      'ленивый %s: собран в работе, выполнен после её конца: TransactionClosedError',
      async (_name, build) => {
        const start = database.queries.length;
        const result = await withAccount(accountA, async (tx) => build(tx));

        const error = await errorOf(() => result.lazy);

        expect(error).toBeInstanceOf(TransactionClosedError);
        // В базу ушли только запросы самой транзакции (настройка аккаунта и select 1).
        expect(ownQueriesSince(start).some((text) => text.includes('lazy-marker'))).toBe(false);
        expect(ownQueriesSince(start).some((text) => /^(insert|update|delete)/.test(text))).toBe(
          false,
        );
      },
    );

    it('то же в withoutAccount: сохранённый session.execute после конца работы не доходит до базы', async () => {
      const start = database.queries.length;
      const execute = await withoutAccount(async (tx) => internals(tx).session.execute);

      const error = await errorOf(() => execute(sql`select 'saved-marker-without'`));

      expect(error).toBeInstanceOf(TransactionClosedError);
      expect(ownQueriesSince(start).some((text) => text.includes('saved-marker'))).toBe(false);
    });
  });
});
