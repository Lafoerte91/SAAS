import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql, TransactionRollbackError } from 'drizzle-orm';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { createTestDatabase, type TestDatabase } from './helpers/test-database.ts';
import { probeMigrationsFolder } from './db-probe/migrations-folder.ts';
import { probeNotes } from './db-probe/schema.ts';

// TASK-012: Row Level Security на PGlite (ТЗ, разделы 2 п. 10, 9, 11). Пробная таблица, не продукт.
//
// В PGlite один пользователь postgres, и он суперпользователь: суперпользователь обходит RLS всегда.
// Поэтому запросы «от имени приложения» идут под ролью probe_app_user (не суперпользователь,
// не владелец таблицы), на неё тест переключается через SET LOCAL ROLE внутри транзакции.

type Transaction = Parameters<Parameters<PgliteDatabase['transaction']>[0]>[0];

const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const accountB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

// Код ошибки PostgreSQL «нет прав», им же отвечает нарушение WITH CHECK политики RLS.
const INSUFFICIENT_PRIVILEGE = '42501';

describe('Row Level Security на PGlite', () => {
  let database: TestDatabase;

  // Транзакция от имени приложения. accountId === null: аккаунт в сеансе не задан.
  // set_config(..., true) и SET LOCAL действуют только до конца транзакции.
  // SET LOCAL ROLE здесь ТОЛЬКО ДЛЯ ТЕСТОВ: из такой роли выходят командой RESET ROLE
  // (docs/security/TASK-012.md, Н-2). На сервере приложение входит ролью saas_app, без SET ROLE.
  async function asApp<T>(
    accountId: string | null,
    work: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    return database.db.transaction(async (tx) => {
      await tx.execute(sql`set local role probe_app_user`);
      if (accountId !== null) {
        await tx.execute(sql`select set_config('app.account_id', ${accountId}, true)`);
      }
      return work(tx);
    });
  }

  // Выполняет проверку и откатывает транзакцию: изменения схемы для опыта не остаются в базе.
  async function inRolledBackTransaction(work: (tx: Transaction) => Promise<void>): Promise<void> {
    const outcome = await database.db
      .transaction(async (tx) => {
        await work(tx);
        tx.rollback();
      })
      .then(
        () => null,
        (rejected: unknown) => rejected,
      );
    expect(outcome).toBeInstanceOf(TransactionRollbackError);
  }

  // Ошибка, с которой отклонился запрос (или null, если не отклонился).
  async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
      () => null,
      (rejected: unknown) => rejected,
    );
  }

  function postgresCode(error: unknown): unknown {
    return error instanceof Error && error.cause instanceof Object && 'code' in error.cause
      ? error.cause.code
      : undefined;
  }

  async function countAs(tx: Transaction): Promise<number> {
    const result = await tx.execute<{ count: number }>(
      sql`select count(*)::int as count from probe_notes`,
    );
    return result.rows[0]?.count ?? -1;
  }

  beforeAll(async () => {
    database = await createTestDatabase(probeMigrationsFolder);
    // Данные кладёт суперпользователь postgres: на него RLS не действует.
    await database.db.insert(probeNotes).values([
      { accountId: accountA, text: 'A-1' },
      { accountId: accountA, text: 'A-2' },
      { accountId: accountB, text: 'B-1' },
    ]);
  });

  afterAll(async () => {
    await database.close();
  });

  describe('контроль: строки есть, отсекает именно политика', () => {
    it('суперпользователь видит строки обоих аккаунтов (обходит RLS даже с FORCE)', async () => {
      const rows = await database.db.select().from(probeNotes);

      expect(rows).toHaveLength(3);
    });

    it('без RLS роль приложения видит чужие строки', async () => {
      await inRolledBackTransaction(async (tx) => {
        const total = await countAs(tx);
        await tx.execute(sql`alter table probe_notes disable row level security`);
        await tx.execute(sql`set local role probe_app_user`);
        await tx.execute(sql`select set_config('app.account_id', ${accountA}, true)`);

        expect(await countAs(tx)).toBe(total);
        expect(total).toBeGreaterThan(2);
      });
    });
  });

  describe('аккаунт A', () => {
    it('видит только свои строки', async () => {
      const rows = await asApp(accountA, (tx) =>
        tx.select({ text: probeNotes.text }).from(probeNotes),
      );

      expect(rows.map((row) => row.text).sort()).toEqual(['A-1', 'A-2']);
    });

    it('не находит строку B даже по прямому условию', async () => {
      const rows = await asApp(accountA, (tx) =>
        tx.select().from(probeNotes).where(eq(probeNotes.accountId, accountB)),
      );

      expect(rows).toEqual([]);
    });

    it('не может изменить и удалить строки B: затронуто 0 строк', async () => {
      const updated = await asApp(accountA, (tx) =>
        tx
          .update(probeNotes)
          .set({ text: 'взлом' })
          .where(eq(probeNotes.accountId, accountB))
          .returning({ id: probeNotes.id }),
      );
      const deleted = await asApp(accountA, (tx) =>
        tx
          .delete(probeNotes)
          .where(eq(probeNotes.accountId, accountB))
          .returning({ id: probeNotes.id }),
      );

      expect(updated).toEqual([]);
      expect(deleted).toEqual([]);
      const rowsOfB = await database.db
        .select()
        .from(probeNotes)
        .where(eq(probeNotes.accountId, accountB));
      expect(rowsOfB.map((row) => row.text)).toEqual(['B-1']);
    });

    it('не может вставить строку с account_id аккаунта B', async () => {
      const error = await rejectionOf(
        asApp(accountA, (tx) =>
          tx.insert(probeNotes).values({ accountId: accountB, text: 'подброс' }),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('не может перевести свою строку на аккаунт B', async () => {
      const error = await rejectionOf(
        asApp(accountA, (tx) =>
          tx.update(probeNotes).set({ accountId: accountB }).where(eq(probeNotes.text, 'A-1')),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('может вставить строку своего аккаунта', async () => {
      const inserted = await asApp(accountA, (tx) =>
        tx
          .insert(probeNotes)
          .values({ accountId: accountA, text: 'A-3' })
          .returning({ text: probeNotes.text }),
      );

      expect(inserted).toEqual([{ text: 'A-3' }]);
      await database.db.delete(probeNotes).where(eq(probeNotes.text, 'A-3'));
    });
  });

  describe('аккаунт не задан', () => {
    it('не видит ничего', async () => {
      const rows = await asApp(null, (tx) => tx.select().from(probeNotes));

      expect(rows).toEqual([]);
    });

    it('не может вставить строку', async () => {
      const error = await rejectionOf(
        asApp(null, (tx) =>
          tx.insert(probeNotes).values({ accountId: accountA, text: 'без аккаунта' }),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('аккаунт и роль прошлой транзакции не переходят в следующую', async () => {
      await asApp(accountA, (tx) => tx.select().from(probeNotes));

      // Одно соединение PGlite на всех: важно, что SET LOCAL и set_config(..., true) кончились с транзакцией.
      const session = await database.db.execute<{ role: string; account: string | null }>(
        sql`select current_user as role, current_setting('app.account_id', true) as account`,
      );
      const rows = await asApp(null, (tx) => tx.select().from(probeNotes));

      expect(session.rows[0]?.role).toBe('postgres');
      // После транзакции PostgreSQL оставляет пустую строку: поэтому в политике стоит nullif.
      expect(session.rows[0]?.account).toBe('');
      expect(rows).toEqual([]);
    });
  });

  describe('неверное значение аккаунта в настройке сеанса', () => {
    // Чужие данные, которые не должны попасть ни в ответ, ни в текст ошибки.
    const secrets = ['A-1', 'A-2', 'B-1', accountB];

    function postgresMessage(error: unknown): string {
      if (!(error instanceof Error) || !(error.cause instanceof Error)) return '';
      const detail = 'detail' in error.cause ? String(error.cause.detail) : '';
      return `${error.message} ${error.cause.message} ${detail}`;
    }

    it('пустая строка: не видно ничего, ошибки нет', async () => {
      const rows = await asApp('', (tx) => tx.select().from(probeNotes));

      expect(rows).toEqual([]);
    });

    // Поведение PostgreSQL: политика приводит значение к uuid, неверная строка роняет запрос
    // ошибкой 22P02 (неверный текст для типа). В тексте ошибки только само значение настройки.
    it.each([
      ['не UUID', 'not-a-uuid'],
      ['SQL в значении', "' or 1=1 --"],
      ['свой UUID и SQL', `${accountA}' or true --`],
      ['UUID B с пробелами', ` ${accountB} `],
    ])('%s: строк не отдаёт, ошибка 22P02 без чужих данных', async (_name, value) => {
      const error = await rejectionOf(asApp(value, (tx) => tx.select().from(probeNotes)));

      expect(postgresCode(error)).toBe('22P02');
      const message = postgresMessage(error);
      for (const secret of secrets.filter((item) => !value.includes(item))) {
        expect(message).not.toContain(secret);
      }
    });

    it('SQL в значении не выполняется: таблица и строки на месте', async () => {
      await rejectionOf(
        asApp("'; delete from probe_notes; --", (tx) => tx.select().from(probeNotes)),
      );

      const rows = await database.db.select({ text: probeNotes.text }).from(probeNotes);
      expect(rows.map((row) => row.text)).toEqual(expect.arrayContaining(['A-1', 'A-2', 'B-1']));
    });

    it('неверное значение не даёт изменить чужие строки', async () => {
      const error = await rejectionOf(
        asApp('not-a-uuid', (tx) =>
          tx.update(probeNotes).set({ text: 'взлом' }).where(eq(probeNotes.accountId, accountB)),
        ),
      );

      expect(postgresCode(error)).toBe('22P02');
      const rowsOfB = await database.db
        .select({ text: probeNotes.text })
        .from(probeNotes)
        .where(eq(probeNotes.accountId, accountB));
      expect(rowsOfB).toEqual([{ text: 'B-1' }]);
    });

    // Замечание для задачи со схемой: другая запись того же UUID (заглавные буквы, фигурные скобки)
    // PostgreSQL считает тем же аккаунтом. Это не обход: значение и есть UUID аккаунта B.
    // Аккаунт в настройку кладёт только код из сессии, строку из запроса туда не пускаем.
    it('UUID аккаунта в другой записи (заглавные) PostgreSQL считает тем же аккаунтом', async () => {
      const rows = await asApp(accountA.toUpperCase(), (tx) =>
        tx.select({ text: probeNotes.text }).from(probeNotes),
      );

      expect(rows.map((row) => row.text).sort()).toEqual(['A-1', 'A-2']);
    });
  });

  describe('точки сохранения и откат', () => {
    it('вложенные точки сохранения не сбрасывают аккаунт', async () => {
      const texts = await asApp(accountA, async (tx) =>
        tx.transaction(async (savepoint1) =>
          savepoint1.transaction(async (savepoint2) =>
            savepoint2.select({ text: probeNotes.text }).from(probeNotes),
          ),
        ),
      );

      expect(texts.map((row) => row.text).sort()).toEqual(['A-1', 'A-2']);
    });

    it('откат точки сохранения возвращает аккаунт и роль транзакции', async () => {
      const after = await asApp(accountA, async (tx) => {
        // Внутри точки сохранения аккаунт меняется на B, затем точка откатывается.
        const rolledBack = await rejectionOf(
          tx.transaction(async (savepoint) => {
            await savepoint.execute(sql`select set_config('app.account_id', ${accountB}, true)`);
            await savepoint.execute(sql`reset role`);
            savepoint.rollback();
          }),
        );
        expect(rolledBack).toBeInstanceOf(TransactionRollbackError);

        const session = await tx.execute<{ role: string; account: string }>(
          sql`select current_user as role, current_setting('app.account_id', true) as account`,
        );
        const rows = await tx.select({ text: probeNotes.text }).from(probeNotes);
        return { session: session.rows[0], texts: rows.map((row) => row.text).sort() };
      });

      expect(after.session).toEqual({ role: 'probe_app_user', account: accountA });
      expect(after.texts).toEqual(['A-1', 'A-2']);
    });

    it('после упавшего запроса в точке сохранения транзакция продолжает работать от A', async () => {
      const texts = await asApp(accountA, async (tx) => {
        const failed = await rejectionOf(
          tx.transaction((savepoint) =>
            savepoint.insert(probeNotes).values({ accountId: accountB, text: 'подброс' }),
          ),
        );
        expect(postgresCode(failed)).toBe(INSUFFICIENT_PRIVILEGE);
        const rows = await tx.select({ text: probeNotes.text }).from(probeNotes);
        return rows.map((row) => row.text).sort();
      });

      expect(texts).toEqual(['A-1', 'A-2']);
    });

    it('после отката транзакции следующий запрос без аккаунта не видит ничего', async () => {
      const rolledBack = await rejectionOf(
        asApp(accountA, async (tx) => {
          await tx.select().from(probeNotes);
          tx.rollback();
        }),
      );
      expect(rolledBack).toBeInstanceOf(TransactionRollbackError);

      const rows = await asApp(null, (tx) => tx.select().from(probeNotes));
      const session = await database.db.execute<{ role: string; account: string | null }>(
        sql`select current_user as role, current_setting('app.account_id', true) as account`,
      );

      expect(rows).toEqual([]);
      expect(session.rows[0]?.role).toBe('postgres');
      expect(session.rows[0]?.account).toBe('');
    });

    it('после транзакции, упавшей с ошибкой, следующий запрос без аккаунта не видит ничего', async () => {
      await rejectionOf(
        asApp(accountA, (tx) =>
          tx.insert(probeNotes).values({ accountId: accountB, text: 'подброс' }),
        ),
      );

      const rows = await asApp(null, (tx) => tx.select().from(probeNotes));

      expect(rows).toEqual([]);
    });
  });

  // ИЗВЕСТНОЕ ОГРАНИЧЕНИЕ RLS (так устроен PostgreSQL): уникальный ключ проверяется по всем
  // строкам таблицы, в том числе невидимым. Вставка, конфликтующая с чужой строкой, падает 23505,
  // и по этому аккаунт A узнаёт, что такое значение у кого-то есть. Вывод для схемы продукта:
  // уникальные ключи на таблицах клиента включают account_id, глобальные ключи только там,
  // где знание о существовании значения не секрет (например, повтор события от площадки).
  describe('уникальный ключ и чужие строки (известное ограничение)', () => {
    const UNIQUE_VIOLATION = '23505';

    it('вставка с первичным ключом чужой строки даёт 23505, чужие данные не раскрываются', async () => {
      const [rowOfB] = await database.db
        .select({ id: probeNotes.id })
        .from(probeNotes)
        .where(eq(probeNotes.accountId, accountB));
      expect(rowOfB).toBeDefined();
      const idOfB = rowOfB?.id ?? '';

      const error = await rejectionOf(
        asApp(accountA, (tx) =>
          tx.insert(probeNotes).values({ id: idOfB, accountId: accountA, text: 'A-копия' }),
        ),
      );

      expect(postgresCode(error)).toBe(UNIQUE_VIOLATION);
      const cause = error instanceof Error ? error.cause : undefined;
      const detail = cause instanceof Object && 'detail' in cause ? String(cause.detail) : '';
      expect(detail).not.toContain('B-1');
      expect(detail).not.toContain(accountB);
      // Строка B не тронута.
      const rowsOfB = await database.db
        .select({ text: probeNotes.text })
        .from(probeNotes)
        .where(eq(probeNotes.id, idOfB));
      expect(rowsOfB).toEqual([{ text: 'B-1' }]);
    });

    it('с ON CONFLICT DO NOTHING такая вставка молча не проходит', async () => {
      const [rowOfB] = await database.db
        .select({ id: probeNotes.id })
        .from(probeNotes)
        .where(eq(probeNotes.accountId, accountB));
      const idOfB = rowOfB?.id ?? '';

      const inserted = await asApp(accountA, (tx) =>
        tx
          .insert(probeNotes)
          .values({ id: idOfB, accountId: accountA, text: 'A-копия' })
          .onConflictDoNothing()
          .returning({ id: probeNotes.id }),
      );

      expect(inserted).toEqual([]);
      const rowsOfB = await database.db
        .select({ accountId: probeNotes.accountId, text: probeNotes.text })
        .from(probeNotes)
        .where(eq(probeNotes.id, idOfB));
      expect(rowsOfB).toEqual([{ accountId: accountB, text: 'B-1' }]);
    });

    it('глобальный уникальный ключ на данные клиента: конфликт с невидимой строкой B даёт 23505', async () => {
      await inRolledBackTransaction(async (tx) => {
        await tx.execute(sql`create unique index probe_notes_text_unique on probe_notes (text)`);
        await tx.execute(sql`set local role probe_app_user`);
        await tx.execute(sql`select set_config('app.account_id', ${accountA}, true)`);
        // Строки B аккаунт A не видит.
        expect(await countAs(tx)).toBe(2);

        const error = await rejectionOf(
          tx.transaction((savepoint) =>
            savepoint.insert(probeNotes).values({ accountId: accountA, text: 'B-1' }),
          ),
        );

        expect(postgresCode(error)).toBe(UNIQUE_VIOLATION);
      });
    });

    it('ключ с account_id: одинаковое значение у разных аккаунтов не конфликтует', async () => {
      await inRolledBackTransaction(async (tx) => {
        await tx.execute(
          sql`create unique index probe_notes_account_text_unique on probe_notes (account_id, text)`,
        );
        await tx.execute(sql`set local role probe_app_user`);
        await tx.execute(sql`select set_config('app.account_id', ${accountA}, true)`);

        const inserted = await tx
          .insert(probeNotes)
          .values({ accountId: accountA, text: 'B-1' })
          .returning({ text: probeNotes.text });

        expect(inserted).toEqual([{ text: 'B-1' }]);
      });
    });
  });

  describe('владелец таблицы', () => {
    it('с FORCE владелец без своей политики не видит ничего', async () => {
      await inRolledBackTransaction(async (tx) => {
        // Контроль: строки в таблице есть (суперпользователь видит их в той же транзакции).
        expect(await countAs(tx)).toBeGreaterThan(0);
        await tx.execute(sql`create role probe_owner nologin`);
        await tx.execute(sql`alter table probe_notes owner to probe_owner`);
        await tx.execute(sql`set local role probe_owner`);

        expect(await countAs(tx)).toBe(0);
      });
    });

    it('без FORCE владелец обходит политику и видит все строки', async () => {
      await inRolledBackTransaction(async (tx) => {
        // Сколько строк есть на самом деле, считает суперпользователь в той же транзакции:
        // так тест не зависит от того, что оставили или убрали другие тесты файла.
        const total = await countAs(tx);
        expect(total).toBeGreaterThan(0);
        await tx.execute(sql`create role probe_owner nologin`);
        await tx.execute(sql`alter table probe_notes owner to probe_owner`);
        await tx.execute(sql`alter table probe_notes no force row level security`);
        await tx.execute(sql`set local role probe_owner`);

        expect(await countAs(tx)).toBe(total);
      });
    });
  });
});
