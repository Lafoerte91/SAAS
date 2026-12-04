import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { accounts, users, withAccount, withoutAccount, type Transaction } from '../src/db/index.ts';
import { DatabaseError, NestedTransactionError, TransactionClosedError } from '../src/db/access.ts';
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
