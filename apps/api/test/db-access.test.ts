import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql, TransactionRollbackError } from 'drizzle-orm';
import {
  accounts,
  emailTokens,
  memberships,
  serviceAdmins,
  sessions,
  userAccounts,
  users,
  withAccount,
  withoutAccount,
  type Transaction,
} from '../src/db/index.ts';
import { DatabaseError, InvalidAccountIdError } from '../src/db/access.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-014: единственный путь к данным клиента (Т-3, Т-4) и изоляция аккаунтов на таблицах
// продукта (Т-5). Запросы приложения идут под ролью saas_app (её включает помощник тестов),
// данные для опытов кладёт суперпользователь postgres, на которого RLS не действует.

const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const accountB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const accountC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const userA = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const userB = 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1';

const INSUFFICIENT_PRIVILEGE = '42501';

// Ошибка, с которой отклонился запрос (или null, если не отклонился).
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (rejected: unknown) => rejected,
  );
}

// Код ошибки PostgreSQL. withAccount и withoutAccount отдают ошибку базы только своей
// DatabaseError с кодом (Н-2): исходная ошибка драйвера с параметрами наружу не выходит.
function postgresCode(error: unknown): unknown {
  return error instanceof DatabaseError ? error.code : undefined;
}

async function accountNames(tx: Transaction): Promise<string[]> {
  const rows = await tx.select({ name: accounts.name }).from(accounts);
  return rows.map((row) => row.name).sort();
}

describe('слой данных: withAccount и withoutAccount', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    const db = database.db;
    await db.insert(users).values([
      { id: userA, email: 'a@example.test', passwordHash: 'HASH-A' },
      { id: userB, email: 'b@example.test', passwordHash: 'HASH-B' },
    ]);
    await db.insert(accounts).values([
      { id: accountA, name: 'Аккаунт A' },
      { id: accountB, name: 'Аккаунт B' },
    ]);
    await db.insert(memberships).values([
      { accountId: accountA, userId: userA, role: 'owner' },
      { accountId: accountB, userId: userB, role: 'owner' },
    ]);
    await db.insert(userAccounts).values([
      { userId: userA, accountId: accountA },
      { userId: userB, accountId: accountB },
    ]);
  });

  afterAll(async () => {
    await database.close();
  });

  describe('контроль: строки есть, отсекает именно политика', () => {
    it('суперпользователь видит оба аккаунта', async () => {
      const rows = await database.db.select().from(accounts);

      expect(rows.length).toBeGreaterThanOrEqual(2);
    });

    it('без RLS роль приложения в withAccount(A) видит аккаунт B', async () => {
      // Опыт в откатываемой транзакции: RLS выключается только внутри неё.
      const outcome = await rejectionOf(
        database.db.transaction(async (tx) => {
          await tx.execute(sql`alter table accounts disable row level security`);
          await tx.execute(sql`alter table memberships disable row level security`);
          await tx.execute(sql`set local role saas_app`);
          await tx.execute(sql`select set_config('app.account_id', ${accountA}, true)`);
          const names = await accountNames(tx);
          const memberRows = await tx.select().from(memberships);
          expect(names).toEqual(['Аккаунт A', 'Аккаунт B']);
          expect(memberRows).toHaveLength(2);
          tx.rollback();
        }),
      );
      expect(outcome).toBeInstanceOf(TransactionRollbackError);
    });
  });

  describe('withAccount: проверка номера аккаунта', () => {
    it.each([
      ['пустая строка', ''],
      ['не UUID', 'not-a-uuid'],
      ['SQL в значении', `${accountA}' or true --`],
      ['UUID с пробелами', ` ${accountA} `],
    ])('%s: ошибка до обращения к базе, значение не в тексте', async (_name, value) => {
      const before = database.queries.length;

      const error = await rejectionOf(withAccount(value, (tx) => accountNames(tx)));

      expect(error).toBeInstanceOf(InvalidAccountIdError);
      if (value !== '') {
        expect(String(error)).not.toContain(value);
      }
      expect(database.queries.length).toBe(before);
    });
  });

  describe('withAccount: первый запрос транзакции', () => {
    it('set_config(app.account_id, $1, true) с параметром, раньше запросов работы', async () => {
      const start = database.queries.length;

      await withAccount(accountA, (tx) => accountNames(tx));

      // Помощник тестов сначала включает роль saas_app (только в тестах), дальше идёт withAccount.
      const own = database.queries
        .slice(start)
        .filter((query) => !/set local role/i.test(query.sql));
      expect(own[0]?.sql).toBe("select set_config('app.account_id', $1, true)");
      expect(own[0]?.params).toEqual([accountA]);
      expect(own[1]?.sql).toMatch(/from "accounts"/);
    });
  });

  describe('аккаунт A на таблицах продукта', () => {
    it('видит только свой аккаунт и свои членства', async () => {
      const seen = await withAccount(accountA, async (tx) => ({
        names: await accountNames(tx),
        members: await tx.select({ userId: memberships.userId }).from(memberships),
      }));

      expect(seen.names).toEqual(['Аккаунт A']);
      expect(seen.members).toEqual([{ userId: userA }]);
    });

    it('не находит аккаунт B и его членства даже по прямому условию', async () => {
      const seen = await withAccount(accountA, async (tx) => ({
        account: await tx.select().from(accounts).where(eq(accounts.id, accountB)),
        members: await tx.select().from(memberships).where(eq(memberships.accountId, accountB)),
      }));

      expect(seen).toEqual({ account: [], members: [] });
    });

    it('не меняет и не удаляет строки B: затронуто 0 строк, B на месте', async () => {
      const changed = await withAccount(accountA, async (tx) => ({
        accounts: await tx
          .update(accounts)
          .set({ name: 'взлом', balanceKopecks: 1 })
          .where(eq(accounts.id, accountB))
          .returning({ id: accounts.id }),
        membershipsUpdated: await tx
          .update(memberships)
          .set({ role: 'member' })
          .where(eq(memberships.accountId, accountB))
          .returning({ userId: memberships.userId }),
        membershipsDeleted: await tx
          .delete(memberships)
          .where(eq(memberships.accountId, accountB))
          .returning({ userId: memberships.userId }),
        accountsDeleted: await tx
          .delete(accounts)
          .where(eq(accounts.id, accountB))
          .returning({ id: accounts.id }),
      }));

      expect(changed).toEqual({
        accounts: [],
        membershipsUpdated: [],
        membershipsDeleted: [],
        accountsDeleted: [],
      });
      const [rowB] = await database.db.select().from(accounts).where(eq(accounts.id, accountB));
      expect(rowB?.name).toBe('Аккаунт B');
      expect(rowB?.balanceKopecks).toBe(0);
      const membersB = await database.db
        .select({ role: memberships.role })
        .from(memberships)
        .where(eq(memberships.accountId, accountB));
      expect(membersB).toEqual([{ role: 'owner' }]);
    });

    it('не создаёт чужой аккаунт и членство в чужом аккаунте', async () => {
      const newAccount = await rejectionOf(
        withAccount(accountA, (tx) => tx.insert(accounts).values({ id: accountC, name: 'чужой' })),
      );
      const foreignMembership = await rejectionOf(
        withAccount(accountA, (tx) =>
          tx.insert(memberships).values({ accountId: accountB, userId: userA, role: 'owner' }),
        ),
      );

      expect(postgresCode(newAccount)).toBe(INSUFFICIENT_PRIVILEGE);
      expect(postgresCode(foreignMembership)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('не переводит своё членство в аккаунт B', async () => {
      const error = await rejectionOf(
        withAccount(accountA, (tx) =>
          tx
            .update(memberships)
            .set({ accountId: accountB })
            .where(eq(memberships.accountId, accountA)),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('параллельные транзакции A и B видят каждая своё', async () => {
      const [seenA, seenB] = await Promise.all([
        withAccount(accountA, (tx) => accountNames(tx)),
        withAccount(accountB, (tx) => accountNames(tx)),
      ]);

      expect(seenA).toEqual(['Аккаунт A']);
      expect(seenB).toEqual(['Аккаунт B']);
    });
  });

  describe('withoutAccount', () => {
    it('таблицы клиента не видны, вставка в них не проходит', async () => {
      const seen = await withoutAccount(async (tx) => ({
        accounts: await tx.select().from(accounts),
        memberships: await tx.select().from(memberships),
      }));
      const insert = await rejectionOf(
        withoutAccount((tx) => tx.insert(accounts).values({ id: accountC, name: 'без аккаунта' })),
      );

      expect(seen).toEqual({ accounts: [], memberships: [] });
      expect(postgresCode(insert)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('таблицы без данных клиента доступны: пользователи, указатель, сессии, ссылки', async () => {
      const seen = await withoutAccount(async (tx) => ({
        users: await tx.select({ id: users.id }).from(users).where(eq(users.id, userA)),
        pointers: await tx
          .select({ accountId: userAccounts.accountId })
          .from(userAccounts)
          .where(eq(userAccounts.userId, userA)),
        sessions: await tx.select({ userId: sessions.userId }).from(sessions),
        tokens: await tx.select({ userId: emailTokens.userId }).from(emailTokens),
      }));

      expect(seen.users).toEqual([{ id: userA }]);
      expect(seen.pointers).toEqual([{ accountId: accountA }]);
      expect(seen.sessions).toEqual([]);
      expect(seen.tokens).toEqual([]);
    });

    // Страховка: в коде сервера сеансовых настроек нет (проверяет db-code-rules.test.ts),
    // но если на соединении всё же осталась настройка уровня сеанса, withoutAccount её перекрывает.
    it('перекрывает аккаунт, оставленный на соединении настройкой уровня сеанса', async () => {
      // ТОЛЬКО ДЛЯ ОПЫТА: имитация утечки, set_config(..., false) живёт до конца соединения.
      await database.db.execute(sql`select set_config('app.account_id', ${accountA}, false)`);
      try {
        const names = await withoutAccount((tx) => accountNames(tx));

        expect(names).toEqual([]);
      } finally {
        await database.db.execute(sql`select set_config('app.account_id', '', false)`);
      }
    });
  });

  // Рекомендация 6 reviewer: роль приложения меняет в users только почту, хеш пароля
  // и отметку о подтверждении почты.
  describe('права роли приложения на users', () => {
    it('почта, хеш пароля и подтверждение почты обновляются', async () => {
      const updated = await withoutAccount((tx) =>
        tx
          .update(users)
          .set({ email: 'a@example.test', passwordHash: 'HASH-A', emailVerifiedAt: null })
          .where(eq(users.id, userA))
          .returning({ id: users.id }),
      );

      expect(updated).toEqual([{ id: userA }]);
    });
  });

  // Н-4 (docs/security/TASK-014.md): у роли приложения на таблицах без политики только
  // нужные права. Каскады от удаления членства идут от владельца таблиц и работают без них
  // (тесты «удаление членства ...» ниже и в accounts.test.ts).
  describe('узкие права на указатель, сессии и одноразовые ссылки', () => {
    const sessionHash = 'SESSION-RIGHTS';
    const tokenId = 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1';
    const later = new Date(Date.now() + 120_000);

    beforeAll(async () => {
      await database.db.insert(sessions).values({
        idHash: sessionHash,
        userId: userA,
        currentAccountId: null,
        expiresAt: new Date(Date.now() + 60_000),
      });
      await database.db.insert(emailTokens).values({
        id: tokenId,
        userId: userA,
        kind: 'verify',
        tokenHash: 'TOKEN-RIGHTS',
        expiresAt: new Date(Date.now() + 60_000),
      });
    });

    afterAll(async () => {
      await database.db.delete(sessions).where(eq(sessions.idHash, sessionHash));
      await database.db.delete(emailTokens).where(eq(emailTokens.id, tokenId));
    });

    it('указатель не удаляется ролью приложения: 42501, указатель на месте', async () => {
      const error = await rejectionOf(
        withoutAccount((tx) => tx.delete(userAccounts).where(eq(userAccounts.userId, userB))),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
      const rows = await database.db
        .select()
        .from(userAccounts)
        .where(eq(userAccounts.userId, userB));
      expect(rows).toEqual([{ userId: userB, accountId: accountB }]);
    });

    it.each([
      ['user_id', { userId: userB }],
      ['id_hash', { idHash: 'SESSION-STOLEN' }],
    ] as const)('сессия: %s не меняется ролью приложения: 42501', async (_column, change) => {
      const error = await rejectionOf(
        withoutAccount((tx) =>
          tx.update(sessions).set(change).where(eq(sessions.idHash, sessionHash)),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('сессия: текущий аккаунт и срок меняются', async () => {
      const updated = await withoutAccount((tx) =>
        tx
          .update(sessions)
          .set({ currentAccountId: accountA, expiresAt: later })
          .where(eq(sessions.idHash, sessionHash))
          .returning({ currentAccountId: sessions.currentAccountId }),
      );

      expect(updated).toEqual([{ currentAccountId: accountA }]);
    });

    it.each([
      ['user_id', { userId: userB }],
      ['token_hash', { tokenHash: 'TOKEN-STOLEN' }],
      ['expires_at', { expiresAt: later }],
      ['kind', { kind: 'reset' }],
    ] as const)(
      'одноразовая ссылка: %s не меняется ролью приложения: 42501',
      async (_column, change) => {
        const error = await rejectionOf(
          withoutAccount((tx) =>
            tx.update(emailTokens).set(change).where(eq(emailTokens.id, tokenId)),
          ),
        );

        expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
      },
    );

    it('одноразовая ссылка: отметка об использовании ставится', async () => {
      const updated = await withoutAccount((tx) =>
        tx
          .update(emailTokens)
          .set({ usedAt: new Date() })
          .where(eq(emailTokens.id, tokenId))
          .returning({ id: emailTokens.id }),
      );

      expect(updated).toEqual([{ id: tokenId }]);
    });
  });

  // Р-1 reviewer, круг 2: флаг администратора сервиса не колонка users (её роль приложения
  // могла бы заполнить при вставке пользователя), а строка отдельной таблицы service_admins.
  // Роль приложения её только читает, строки добавляет владелец saas_owner.
  describe('администраторы сервиса: service_admins', () => {
    beforeAll(async () => {
      // Строку добавляет владелец таблиц, как это будет на сервере.
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`set local role saas_owner`);
        await tx.insert(serviceAdmins).values({ userId: userB });
      });
    });

    it('роль приложения читает список администраторов', async () => {
      const rows = await withoutAccount((tx) =>
        tx.select({ userId: serviceAdmins.userId }).from(serviceAdmins),
      );

      expect(rows).toEqual([{ userId: userB }]);
    });

    it('роль приложения не добавляет администратора: 42501', async () => {
      const error = await rejectionOf(
        withoutAccount((tx) => tx.insert(serviceAdmins).values({ userId: userA })),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('роль приложения не меняет и не удаляет администратора: 42501', async () => {
      const updated = await rejectionOf(
        withoutAccount((tx) =>
          tx.update(serviceAdmins).set({ userId: userA }).where(eq(serviceAdmins.userId, userB)),
        ),
      );
      const deleted = await rejectionOf(
        withoutAccount((tx) => tx.delete(serviceAdmins).where(eq(serviceAdmins.userId, userB))),
      );

      expect(postgresCode(updated)).toBe(INSUFFICIENT_PRIVILEGE);
      expect(postgresCode(deleted)).toBe(INSUFFICIENT_PRIVILEGE);
      const rows = await database.db.select().from(serviceAdmins);
      expect(rows).toEqual([{ userId: userB }]);
    });
  });

  // Рекомендация 5 reviewer: текущий аккаунт сессии ссылается на указатель
  // (user_id, account_id), а не просто на accounts.
  describe('sessions.current_account_id', () => {
    const FOREIGN_KEY_VIOLATION = '23503';

    it('в сессию нельзя записать аккаунт, где пользователь не состоит: 23503', async () => {
      const error = await rejectionOf(
        withoutAccount((tx) =>
          tx.insert(sessions).values({
            idHash: 'SESSION-FOREIGN',
            userId: userA,
            currentAccountId: accountB,
            expiresAt: new Date(Date.now() + 60_000),
          }),
        ),
      );

      expect(postgresCode(error)).toBe(FOREIGN_KEY_VIOLATION);
    });

    it('аккаунт, где пользователь состоит, и пустой текущий аккаунт записываются', async () => {
      const expiresAt = new Date(Date.now() + 60_000);
      await withoutAccount(async (tx) => {
        await tx.insert(sessions).values([
          { idHash: 'SESSION-OWN', userId: userA, currentAccountId: accountA, expiresAt },
          { idHash: 'SESSION-NONE', userId: userA, currentAccountId: null, expiresAt },
        ]);
        await tx.delete(sessions).where(eq(sessions.userId, userA));
      });
    });

    it('удаление членства обнуляет текущий аккаунт сессии, сессия остаётся', async () => {
      const accountD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const userD = 'd1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1';
      // Данные кладёт суперпользователь; удаление идёт путём приложения.
      await database.db
        .insert(users)
        .values({ id: userD, email: 'd@example.test', passwordHash: 'H' });
      await database.db.insert(accounts).values({ id: accountD, name: 'Аккаунт D' });
      await database.db
        .insert(memberships)
        .values({ accountId: accountD, userId: userD, role: 'owner' });
      await database.db.insert(userAccounts).values({ userId: userD, accountId: accountD });
      await database.db.insert(sessions).values({
        idHash: 'SESSION-D',
        userId: userD,
        currentAccountId: accountD,
        expiresAt: new Date(Date.now() + 60_000),
      });

      await withAccount(accountD, (tx) =>
        tx.delete(memberships).where(eq(memberships.userId, userD)),
      );

      const rows = await database.db
        .select({ userId: sessions.userId, currentAccountId: sessions.currentAccountId })
        .from(sessions)
        .where(eq(sessions.idHash, 'SESSION-D'));
      expect(rows).toEqual([{ userId: userD, currentAccountId: null }]);
    });
  });

  describe('откат и следующая транзакция', () => {
    it('после отката withAccount(A) следующий запрос без аккаунта чист', async () => {
      const rolledBack = await rejectionOf(
        withAccount(accountA, async (tx) => {
          await tx.update(accounts).set({ name: 'откатится' }).where(eq(accounts.id, accountA));
          tx.rollback();
        }),
      );
      expect(rolledBack).toBeInstanceOf(TransactionRollbackError);

      // Настройка на соединении после отката: смотрит суперпользователь вне транзакции.
      const session = await database.db.execute<{ account: string | null }>(
        sql`select current_setting('app.account_id', true) as account`,
      );
      const names = await withoutAccount((tx) => accountNames(tx));
      const [rowA] = await database.db.select().from(accounts).where(eq(accounts.id, accountA));

      expect(session.rows[0]?.account ?? '').toBe('');
      expect(names).toEqual([]);
      expect(rowA?.name).toBe('Аккаунт A');
    });

    it('после ошибки в withAccount(A) следующий запрос без аккаунта чист, роль не осталась', async () => {
      await rejectionOf(
        withAccount(accountA, (tx) =>
          tx.insert(memberships).values({ accountId: accountB, userId: userA, role: 'owner' }),
        ),
      );

      const names = await withoutAccount((tx) => accountNames(tx));
      const session = await database.db.execute<{ role: string; account: string | null }>(
        sql`select current_user as role, current_setting('app.account_id', true) as account`,
      );

      expect(names).toEqual([]);
      expect(session.rows[0]?.role).toBe('postgres');
      expect(session.rows[0]?.account ?? '').toBe('');
    });
  });
});
