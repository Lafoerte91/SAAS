import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { accounts, users, withAccount, withoutAccount, type Transaction } from '../src/db/index.ts';
import {
  DatabaseError,
  NestedTransactionError,
  TransactionClosedError,
  TransactionInternalsError,
} from '../src/db/access.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// Н-1 (docs/security/TASK-014.md): охрана единственного пути не должна держаться на PGlite.
// На пуле pg три ошибки разработчика прошли бы молча, поэтому их ловит сам access.ts:
// 1) транзакция использована после своего конца;
// 2) ошибка SQL поймана внутри работы, а работа вернула «успех»;
// 3) withAccount / withoutAccount вызван внутри другой работы.

const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const accountB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (rejected: unknown) => rejected,
  );
}

// Вложенный вызов на PGlite без охраны зависает навсегда. Чтобы тест падал понятно,
// а не по общему пределу времени, ждём не дольше 3 с.
async function rejectionWithin(promise: Promise<unknown>, milliseconds = 3000): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise((resolve) => {
    timer = setTimeout(() => resolve('завис'), milliseconds);
  });
  try {
    return await Promise.race([rejectionOf(promise), hang]);
  } finally {
    clearTimeout(timer);
  }
}

describe('охрана транзакции в withAccount и withoutAccount (Н-1)', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    await database.db.insert(accounts).values([
      { id: accountA, name: 'Аккаунт A' },
      { id: accountB, name: 'Аккаунт B' },
    ]);
  });

  afterAll(async () => {
    await database.close();
  });

  describe('транзакция после своего конца', () => {
    it('сохранённый объект транзакции после конца работы бросает TransactionClosedError', async () => {
      let saved: Transaction | undefined;
      await withAccount(accountA, async (tx) => {
        saved = tx;
      });

      const error = await rejectionOf(Promise.resolve().then(() => saved?.select().from(accounts)));

      expect(error).toBeInstanceOf(TransactionClosedError);
    });

    it('запрос, собранный в работе и выполненный после её конца, бросает TransactionClosedError', async () => {
      // Работа вернула не результат, а сам запрос внутри объекта: await его не выполнил.
      const result = await withAccount(accountA, async (tx) => ({
        lazy: tx.select({ name: accounts.name }).from(accounts),
      }));

      const error = await rejectionOf(Promise.resolve().then(() => result.lazy));

      expect(error).toBeInstanceOf(TransactionClosedError);
    });

    it('после ошибки в работе сохранённая транзакция тоже закрыта', async () => {
      let saved: Transaction | undefined;
      await rejectionOf(
        withoutAccount(async (tx) => {
          saved = tx;
          throw new Error('сбой работы');
        }),
      );

      const error = await rejectionOf(Promise.resolve().then(() => saved?.select().from(users)));

      expect(error).toBeInstanceOf(TransactionClosedError);
    });

    it('текст ошибки постоянный и понятный', () => {
      expect(new TransactionClosedError().message).toBe(
        'транзакция уже закончилась: объект tx нельзя использовать вне работы withAccount / withoutAccount',
      );
    });
  });

  describe('проглоченная ошибка SQL', () => {
    it('работа поймала ошибку запроса и вернула значение: withAccount бросает DatabaseError', async () => {
      const outcome = await rejectionOf(
        withAccount(accountA, async (tx) => {
          try {
            // Повтор первичного ключа: запрос падает, транзакция прервана.
            await tx.insert(accounts).values({ id: accountA, name: 'повтор' });
          } catch {
            // Ошибка проглочена: на пуле pg COMMIT молча стал бы откатом.
          }
          return 'успех';
        }),
      );

      expect(outcome).toBeInstanceOf(DatabaseError);
      // 25P02: транзакция прервана, команды до её конца не выполняются.
      expect(outcome).toMatchObject({ code: '25P02' });
    });

    it('перед фиксацией идёт проверочный select 1: последний запрос транзакции', async () => {
      const start = database.queries.length;

      await withAccount(accountA, (tx) => tx.select().from(accounts));

      const own = database.queries.slice(start).map((query) => query.sql);
      expect(own.at(-1)).toBe('select 1');
    });
  });

  // TASK-016 (замечание к разделу 1 повторной проверки): Drizzle готовит запрос tx.execute
  // сразу при вызове. Сейчас охрана срабатывает из-за внутреннего устройства Drizzle 0.45.4;
  // тест нужен, чтобы при обновлении Drizzle это не пропало молча.
  describe('ленивый tx.execute', () => {
    it('собран в работе, выполнен после её конца: TransactionClosedError, в базу не ушёл', async () => {
      const start = database.queries.length;
      const result = await withAccount(accountA, async (tx) => ({
        lazy: tx.execute(sql`select 'lazy-execute-marker'`),
      }));

      const error = await rejectionOf(Promise.resolve().then(() => result.lazy));

      expect(error).toBeInstanceOf(TransactionClosedError);
      const own = database.queries.slice(start).map((query) => query.sql);
      expect(own.some((text) => text.includes('lazy-execute-marker'))).toBe(false);
    });
  });

  // Н-6 (TASK-016): обход обёртки транзакции отражением и приведением типа.
  // Object.getOwnPropertyDescriptor не проходит через ловушку get и отдавал сырую session,
  // а через session.client был виден сырой клиент базы. Работе такие обращения не нужны.
  describe('обход обёртки отражением (Н-6)', () => {
    // Тип для приведения: так обходят типы Drizzle, где session и client не видны.
    type Internals = { session: { client: unknown } };

    // Вызвать действие внутри работы и вернуть брошенную ошибку (null, если не бросило).
    async function errorInsideWork(action: (tx: Transaction) => unknown): Promise<unknown> {
      return withAccount(accountA, async (tx) => {
        try {
          action(tx);
          return null;
        } catch (error) {
          return error;
        }
      });
    }

    it.each([
      [
        'Object.getOwnPropertyDescriptor(tx, "session")',
        (tx: Transaction) => Object.getOwnPropertyDescriptor(tx, 'session'),
      ],
      [
        'Object.getOwnPropertyDescriptors(tx)',
        (tx: Transaction) => Object.getOwnPropertyDescriptors(tx),
      ],
      ['{ ...tx }', (tx: Transaction) => ({ ...tx })],
      ['Object.entries(tx)', (tx: Transaction) => Object.entries(tx)],
      [
        'Object.defineProperty(tx, …)',
        (tx: Transaction) => Object.defineProperty(tx, 'extra', { value: 1 }),
      ],
      [
        'tx.поле = значение',
        (tx: Transaction) => {
          (tx as unknown as Record<string, unknown>).extra = 1;
        },
      ],
      ['delete tx.поле', (tx: Transaction) => Reflect.deleteProperty(tx, 'session')],
      [
        '(tx as …).session.client',
        (tx: Transaction) => (tx as unknown as Internals).session.client,
      ],
      [
        'Object.getOwnPropertyDescriptor(session, "client")',
        (tx: Transaction) =>
          Object.getOwnPropertyDescriptor((tx as unknown as Internals).session, 'client'),
      ],
      [
        'Object.defineProperty(session, …)',
        (tx: Transaction) =>
          Object.defineProperty((tx as unknown as Internals).session, 'client', { value: 1 }),
      ],
      // Н-1 (docs/security/TASK-016.md): смена прототипа подменила бы методы настоящей
      // транзакции. Прототип ставится тот же самый: без ловушки это ничего не ломает.
      [
        'Object.setPrototypeOf(tx, …)',
        (tx: Transaction) => Object.setPrototypeOf(tx, Object.getPrototypeOf(tx)),
      ],
      ['Object.preventExtensions(tx)', (tx: Transaction) => Object.preventExtensions(tx)],
      [
        'Object.setPrototypeOf(session, …)',
        (tx: Transaction) => {
          const session = (tx as unknown as Internals).session;
          return Object.setPrototypeOf(session, Object.getPrototypeOf(session));
        },
      ],
      [
        'Object.preventExtensions(session)',
        (tx: Transaction) => Object.preventExtensions((tx as unknown as Internals).session),
      ],
    ])('внутри работы %s: TransactionInternalsError', async (_name, action) => {
      expect(await errorInsideWork(action)).toBeInstanceOf(TransactionInternalsError);
    });

    it('после конца работы getOwnPropertyDescriptor и session.client тоже бросают', async () => {
      let saved: Transaction | undefined;
      await withAccount(accountA, async (tx) => {
        saved = tx;
      });

      expect(() => saved && Object.getOwnPropertyDescriptor(saved, 'session')).toThrow();
      expect(() => (saved as unknown as Internals).session.client).toThrow();
    });

    it('обычные запросы и точка сохранения (tx.transaction) работают', async () => {
      const names = await withAccount(accountA, async (tx) => {
        const inner = await tx.transaction((savepoint) =>
          savepoint.select({ name: accounts.name }).from(accounts),
        );
        const outer = await tx.select({ name: accounts.name }).from(accounts);
        return [...inner, ...outer];
      });

      expect(names).toEqual([{ name: 'Аккаунт A' }, { name: 'Аккаунт A' }]);
    });

    // Замечание 3 reviewer (TASK-016, круг 1): метод session был привязан через bind
    // к сырой session. Сохранённый в работе, после её конца он уходил в драйвер мимо охраны,
    // а на пуле pg это соединение уже отдано другому запросу.
    it('метод session, сохранённый в работе, после её конца бросает TransactionClosedError', async () => {
      type SessionInternals = { session: { execute(query: unknown): Promise<unknown> } };
      const start = database.queries.length;
      const execute = await withAccount(
        accountA,
        async (tx) => (tx as unknown as SessionInternals).session.execute,
      );

      const error = await rejectionOf(
        Promise.resolve().then(() => execute(sql`select 'saved-session-method'`)),
      );

      expect(error).toBeInstanceOf(TransactionClosedError);
      const own = database.queries.slice(start).map((query) => query.sql);
      expect(own.some((text) => text.includes('saved-session-method'))).toBe(false);
    });

    // Н-2 (docs/security/TASK-016.md): session.transaction(cb) на пуле pg отдаёт в cb сырую
    // транзакцию с сырым клиентом. Точки сохранения идут через tx.transaction, не через session.
    it('session.transaction внутри работы: TransactionInternalsError, работа cb не запускается', async () => {
      type SessionInternals = {
        session: { transaction(work: () => Promise<void>): Promise<void> };
      };
      let started = false;

      const error = await withAccount(accountA, (tx) =>
        rejectionOf(
          Promise.resolve().then(() =>
            (tx as unknown as SessionInternals).session.transaction(async () => {
              started = true;
            }),
          ),
        ),
      );

      expect(error).toBeInstanceOf(TransactionInternalsError);
      expect(started).toBe(false);
    });

    it('вложенная точка сохранения (tx.transaction в tx.transaction) работает', async () => {
      const names = await withAccount(accountA, (tx) =>
        tx.transaction((outer) =>
          outer.transaction((inner) => inner.select({ name: accounts.name }).from(accounts)),
        ),
      );

      expect(names).toEqual([{ name: 'Аккаунт A' }]);
    });

    it('текст ошибки постоянный и понятный', () => {
      expect(new TransactionInternalsError().message).toBe(
        'внутренние поля tx недоступны: работайте с базой только через методы tx',
      );
    });
  });

  // Последними: без охраны вложенный вызов на PGlite вешает базу до конца файла.
  describe('вложенный вызов', () => {
    it.each([
      [
        'withAccount внутри withAccount',
        () =>
          withAccount(accountA, () => withAccount(accountB, (tx) => tx.select().from(accounts))),
      ],
      [
        'withoutAccount внутри withAccount',
        () => withAccount(accountA, () => withoutAccount((tx) => tx.select().from(users))),
      ],
      [
        'withAccount внутри withoutAccount',
        () => withoutAccount(() => withAccount(accountA, (tx) => tx.select().from(accounts))),
      ],
    ])('%s: сразу NestedTransactionError', async (_name, call) => {
      const error = await rejectionWithin(call());

      expect(error).toBeInstanceOf(NestedTransactionError);
    });

    it('после отказа вложенному вызову следующие вызовы по очереди и параллельно работают', async () => {
      await rejectionWithin(withAccount(accountA, () => withAccount(accountB, async () => 1)));

      const first = await withAccount(accountA, (tx) =>
        tx.select({ name: accounts.name }).from(accounts),
      );
      const second = await withoutAccount((tx) =>
        tx.select({ id: users.id }).from(users).where(eq(users.email, 'нет такой')),
      );
      const [parallelA, parallelB] = await Promise.all([
        withAccount(accountA, (tx) => tx.select({ name: accounts.name }).from(accounts)),
        withAccount(accountB, (tx) => tx.select({ name: accounts.name }).from(accounts)),
      ]);

      expect(first).toEqual([{ name: 'Аккаунт A' }]);
      expect(second).toEqual([]);
      expect(parallelA).toEqual([{ name: 'Аккаунт A' }]);
      expect(parallelB).toEqual([{ name: 'Аккаунт B' }]);
    });

    it('текст ошибки постоянный и понятный', () => {
      expect(new NestedTransactionError().message).toBe(
        'withAccount / withoutAccount вызван внутри другой работы: передайте tx, а не открывайте новую транзакцию',
      );
    });
  });
});
