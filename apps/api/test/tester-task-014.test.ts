import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq, sql, TransactionRollbackError } from 'drizzle-orm';
import { z } from 'zod';
import {
  accounts,
  botDeletions,
  clientBots,
  conversations,
  conversationVisits,
  DatabaseError,
  memberships,
  messages,
  platformUpdates,
  serviceAdmins,
  sessions,
  siteBots,
  sites,
  userAccounts,
  users,
  visits,
  widgetSettings,
  widgetStatsDaily,
  withAccount,
  withoutAccount,
} from '../src/db/index.ts';
import { buildApp } from '../src/app.ts';
import { createAccountWithOwner, listAccountsOfUser } from '../src/modules/accounts/accounts.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester: TASK-014, тесты шага test. Дополняют тесты исполнителя:
// изоляция в обе стороны по четырём действиям, withoutAccount на всех таблицах под RLS,
// список и создание аккаунтов, обнуление текущего аккаунта сессий, DatabaseError по пяти
// кодам SQLSTATE без значений параметров, откат частичных изменений, service_admins.

const accountA = 'a0a0a0a0-a0a0-4a0a-8a0a-a0a0a0a0a0a0';
const accountB = 'b0b0b0b0-b0b0-4b0b-8b0b-b0b0b0b0b0b0';
const userA = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';
const userB = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
// Второй сотрудник каждого аккаунта: для опытов с членствами.
const helperA = 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3';
const helperB = 'b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3';

const INSUFFICIENT_PRIVILEGE = '42501';

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (rejected: unknown) => rejected,
  );
}

function postgresCode(error: unknown): unknown {
  return error instanceof DatabaseError ? error.code : undefined;
}

// Всё, что можно узнать из ошибки: текст, JSON, вид в консоли со скрытыми полями.
function everythingIn(error: unknown): string {
  return [
    String(error),
    JSON.stringify(error),
    inspect(error, { showHidden: true, depth: 10 }),
  ].join('\n');
}

const countRows = z.object({ rows: z.array(z.object({ n: z.number() })) });

describe('tester: TASK-014', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
    const db = database.db;
    await db.insert(users).values([
      { id: userA, email: 'ta@example.test', passwordHash: 'HASH-TA' },
      { id: userB, email: 'tb@example.test', passwordHash: 'HASH-TB' },
      { id: helperA, email: 'ha@example.test', passwordHash: 'HASH-HA' },
      { id: helperB, email: 'hb@example.test', passwordHash: 'HASH-HB' },
    ]);
    await db.insert(accounts).values([
      { id: accountA, name: 'Аккаунт A', balanceKopecks: 100 },
      { id: accountB, name: 'Аккаунт B', balanceKopecks: 200 },
    ]);
    await db.insert(memberships).values([
      { accountId: accountA, userId: userA, role: 'owner' },
      { accountId: accountB, userId: userB, role: 'owner' },
    ]);
    await db.insert(userAccounts).values([
      { userId: userA, accountId: accountA },
      { userId: userB, accountId: accountB },
    ]);
    // TASK-021: строки в новых таблицах под RLS, чтобы опыт «withoutAccount видит 0» их касался.
    const siteId = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';
    await db
      .insert(sites)
      .values({ id: siteId, accountId: accountA, domain: 'a.ru', siteKey: 'A'.repeat(24) });
    await db
      .insert(widgetSettings)
      .values({ siteId, accountId: accountA, settings: { style: 'strict' } });
    // TASK-022: то же для визитов и счётчиков виджета.
    const visitId = 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1';
    await db.insert(visits).values({
      id: visitId,
      accountId: accountA,
      siteId,
      platform: 'telegram',
      code: 'C'.repeat(16),
      pageUrl: 'https://a.ru/',
      expiresAt: new Date(),
    });
    await db.insert(widgetStatsDaily).values({ accountId: accountA, siteId, date: '2026-12-01' });
    // TASK-024: боты, чаты, сообщения и сырые события.
    const botId = 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2';
    const chatId = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
    await db.insert(clientBots).values({
      id: botId,
      accountId: accountA,
      platform: 'telegram',
      messengerBotId: '1',
      username: 'a_bot',
      tokenEncrypted: 'v1.x.y.z',
      webhookSecretHash: 'h',
      status: 'active',
      welcomeText: 'Привет',
    });
    await db
      .insert(siteBots)
      .values({ accountId: accountA, siteId, platform: 'telegram', clientBotId: botId });
    await db.insert(conversations).values({
      id: chatId,
      accountId: accountA,
      clientBotId: botId,
      platform: 'telegram',
      messengerUserId: '5',
    });
    await db
      .insert(conversationVisits)
      .values({ accountId: accountA, conversationId: chatId, visitId });
    await db
      .insert(messages)
      .values({ accountId: accountA, conversationId: chatId, direction: 'in', type: 'text' });
    await db.insert(platformUpdates).values({
      accountId: accountA,
      source: 'telegram',
      botId,
      updateId: 1,
      payload: {},
    });
  });

  afterAll(async () => {
    await database.close();
  });

  // ---------- Изоляция в обе стороны: чтение, вставка, изменение, удаление ----------

  describe.each([
    ['A против B', accountA, accountB, helperA, 'Аккаунт B'],
    ['B против A', accountB, accountA, helperB, 'Аккаунт A'],
  ] as const)('изоляция %s', (_name, own, other, ownHelper, otherName) => {
    async function otherState() {
      const [account] = await database.db.select().from(accounts).where(eq(accounts.id, other));
      const members = await database.db
        .select({ userId: memberships.userId, role: memberships.role })
        .from(memberships)
        .where(eq(memberships.accountId, other));
      return { account, members };
    }

    it('accounts, чтение: видна только своя строка, чужая не находится по id', async () => {
      const seen = await withAccount(own, async (tx) => ({
        all: await tx.select({ id: accounts.id }).from(accounts),
        byId: await tx.select().from(accounts).where(eq(accounts.id, other)),
      }));

      expect(seen.all).toEqual([{ id: own }]);
      expect(seen.byId).toEqual([]);
    });

    it('memberships, чтение: видны только свои, чужие не находятся по account_id', async () => {
      const seen = await withAccount(own, async (tx) => ({
        all: await tx.select({ accountId: memberships.accountId }).from(memberships),
        byAccount: await tx.select().from(memberships).where(eq(memberships.accountId, other)),
      }));

      expect(seen.all.length).toBeGreaterThan(0);
      expect(seen.all.every((row) => row.accountId === own)).toBe(true);
      expect(seen.byAccount).toEqual([]);
    });

    it('accounts, вставка: строка с чужим id отклоняется 42501', async () => {
      const error = await rejectionOf(
        withAccount(own, (tx) =>
          tx.insert(accounts).values({ id: other, name: 'подмена' }).onConflictDoNothing(),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
      expect((await otherState()).account?.name).toBe(otherName);
    });

    it('memberships, вставка: членство в чужом аккаунте отклоняется 42501', async () => {
      const error = await rejectionOf(
        withAccount(own, (tx) =>
          tx.insert(memberships).values({ accountId: other, userId: ownHelper, role: 'owner' }),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
      expect((await otherState()).members).toHaveLength(1);
    });

    it('accounts и memberships, изменение: 0 строк, чужие данные не изменились', async () => {
      const before = await otherState();

      const changed = await withAccount(own, async (tx) => ({
        accounts: await tx
          .update(accounts)
          .set({ name: 'взлом', balanceKopecks: 999_999 })
          .where(eq(accounts.id, other))
          .returning({ id: accounts.id }),
        allAccounts: await tx
          .update(accounts)
          .set({ timezone: 'UTC' })
          .where(sql`true`)
          .returning({ id: accounts.id }),
        memberships: await tx
          .update(memberships)
          .set({ role: 'member', receivesReport: true })
          .where(eq(memberships.accountId, other))
          .returning({ userId: memberships.userId }),
      }));

      expect(changed.accounts).toEqual([]);
      expect(changed.allAccounts).toEqual([{ id: own }]);
      expect(changed.memberships).toEqual([]);
      expect(await otherState()).toEqual(before);
      // Своё изменение откатываем руками суперпользователем, чтобы не мешать другим тестам.
      await database.db
        .update(accounts)
        .set({ timezone: 'Europe/Moscow' })
        .where(eq(accounts.id, own));
    });

    it('своё членство нельзя перевести в чужой аккаунт: 42501', async () => {
      const error = await rejectionOf(
        withAccount(own, (tx) =>
          tx.update(memberships).set({ accountId: other }).where(eq(memberships.accountId, own)),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('свой аккаунт нельзя перевести на чужой id: ошибка, данные не изменились', async () => {
      const error = await rejectionOf(
        withAccount(own, (tx) =>
          tx.update(accounts).set({ id: other }).where(eq(accounts.id, own)),
        ),
      );

      expect(error).toBeInstanceOf(DatabaseError);
      const [still] = await database.db.select().from(accounts).where(eq(accounts.id, own));
      expect(still).toBeDefined();
    });

    it('accounts и memberships, удаление: 0 строк, чужие данные на месте', async () => {
      const before = await otherState();

      const deleted = await withAccount(own, async (tx) => ({
        memberships: await tx
          .delete(memberships)
          .where(eq(memberships.accountId, other))
          .returning({ userId: memberships.userId }),
        accounts: await tx
          .delete(accounts)
          .where(eq(accounts.id, other))
          .returning({ id: accounts.id }),
      }));

      expect(deleted).toEqual({ memberships: [], accounts: [] });
      expect(await otherState()).toEqual(before);
    });

    it('контроль: со своими строками все четыре действия проходят', async () => {
      const outcome = await rejectionOf(
        withAccount(own, async (tx) => {
          const inserted = await tx
            .insert(memberships)
            .values({ accountId: own, userId: ownHelper, role: 'member' })
            .returning({ userId: memberships.userId });
          const updated = await tx
            .update(memberships)
            .set({ receivesReport: true })
            .where(eq(memberships.userId, ownHelper))
            .returning({ userId: memberships.userId });
          const deleted = await tx
            .delete(memberships)
            .where(eq(memberships.userId, ownHelper))
            .returning({ userId: memberships.userId });
          const renamed = await tx
            .update(accounts)
            .set({ name: 'временно' })
            .where(eq(accounts.id, own))
            .returning({ id: accounts.id });
          expect(inserted).toEqual([{ userId: ownHelper }]);
          expect(updated).toEqual([{ userId: ownHelper }]);
          expect(deleted).toEqual([{ userId: ownHelper }]);
          expect(renamed).toEqual([{ id: own }]);
          tx.rollback();
        }),
      );

      expect(outcome).toBeInstanceOf(TransactionRollbackError);
    });
  });

  // ---------- withoutAccount на всех таблицах под RLS ----------

  describe('withoutAccount не видит ни одной строки таблиц клиента', () => {
    async function rlsTables(): Promise<string[]> {
      const result = await database.db.execute<{ name: string }>(sql`
        select c.relname as name
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
        order by c.relname`);
      return result.rows.map((row) => row.name);
    }

    it('список таблиц под RLS включает accounts и memberships', async () => {
      expect(await rlsTables()).toEqual(expect.arrayContaining(['accounts', 'memberships']));
    });

    it('каждая таблица под RLS: строки есть (суперпользователь), withoutAccount видит 0', async () => {
      const tables = await rlsTables();
      expect(tables.length).toBeGreaterThan(0);

      for (const table of tables) {
        // TASK-033: отметка удаления бота не переживает свою транзакцию (триггер базы),
        // строк после фиксации у неё не бывает. Её проверка: отдельный тест ниже.
        if (table === 'bot_deletions') {
          continue;
        }
        const asSuperuser = countRows.parse(
          await database.db.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`),
        );
        expect(asSuperuser.rows[0]?.n, `${table}: нет строк для опыта`).toBeGreaterThan(0);

        const asApp = await withoutAccount(async (tx) =>
          countRows.parse(
            await tx.execute(sql`select count(*)::int as n from ${sql.identifier(table)}`),
          ),
        );
        expect(asApp.rows[0]?.n, table).toBe(0);
      }
    });

    // TASK-033: строку отметки видно под её аккаунтом, без аккаунта — нет (внутри одной
    // транзакции: после фиксации отметки не остаётся).
    it('bot_deletions: отметка видна под своим аккаунтом, без аккаунта не видна', async () => {
      const outcome = await rejectionOf(
        withAccount(accountA, async (tx) => {
          await tx
            .insert(botDeletions)
            .values({ accountId: accountA, clientBotId: 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2' });
          const count = async () =>
            countRows.parse(await tx.execute(sql`select count(*)::int as n from bot_deletions`))
              .rows[0]?.n;
          const own = await count();
          await tx.execute(sql`select set_config('app.account_id', '', true)`);
          const none = await count();
          expect({ own, none }).toEqual({ own: 1, none: 0 });
          tx.rollback();
        }),
      );

      expect(outcome).toBeInstanceOf(TransactionRollbackError);
    });

    it('изменение и удаление без аккаунта не затрагивают ни одной строки', async () => {
      const touched = await withoutAccount(async (tx) => ({
        accounts: await tx
          .update(accounts)
          .set({ name: 'без аккаунта' })
          .returning({ id: accounts.id }),
        memberships: await tx.delete(memberships).returning({ userId: memberships.userId }),
      }));

      expect(touched).toEqual({ accounts: [], memberships: [] });
      const names = await database.db.select({ name: accounts.name }).from(accounts);
      expect(names.map((row) => row.name)).not.toContain('без аккаунта');
    });

    it('вставка членства без аккаунта: 42501', async () => {
      const error = await rejectionOf(
        withoutAccount((tx) =>
          tx.insert(memberships).values({ accountId: accountA, userId: helperA, role: 'member' }),
        ),
      );

      expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
    });
  });

  // ---------- Создание аккаунта и список аккаунтов ----------

  describe('createAccountWithOwner и listAccountsOfUser', () => {
    async function newUser(email: string): Promise<string> {
      const [row] = await withoutAccount((tx) =>
        tx.insert(users).values({ email, passwordHash: 'H' }).returning({ id: users.id }),
      );
      if (row === undefined) {
        throw new Error('пользователь не создан');
      }
      return row.id;
    }

    it('несуществующий пользователь (верный UUID): пустой список', async () => {
      expect(await listAccountsOfUser('99999999-9999-4999-8999-999999999999')).toEqual([]);
    });

    it('пользователь без аккаунтов: пустой список', async () => {
      const user = await newUser('none@example.test');

      expect(await listAccountsOfUser(user)).toEqual([]);
    });

    it('createAccountWithOwner дважды для одного пользователя: два разных аккаунта, оба в списке', async () => {
      const user = await newUser('twice@example.test');

      const first = await createAccountWithOwner({ ownerUserId: user, name: 'Одинаковое' });
      const second = await createAccountWithOwner({ ownerUserId: user, name: 'Одинаковое' });

      expect(first).not.toBe(second);
      const list = await listAccountsOfUser(user);
      expect(list).toHaveLength(2);
      expect(list).toEqual(
        expect.arrayContaining([
          { accountId: first, name: 'Одинаковое', role: 'owner' },
          { accountId: second, name: 'Одинаковое', role: 'owner' },
        ]),
      );
      const pointers = await database.db
        .select({ accountId: userAccounts.accountId })
        .from(userAccounts)
        .where(eq(userAccounts.userId, user));
      expect(pointers).toHaveLength(2);
    });

    it('несколько аккаунтов, затем удаление членств по одному: список сокращается до пустого', async () => {
      const user = await newUser('many@example.test');
      const ids = [
        await createAccountWithOwner({ ownerUserId: user, name: 'Первый' }),
        await createAccountWithOwner({ ownerUserId: user, name: 'Второй' }),
        await createAccountWithOwner({ ownerUserId: user, name: 'Третий' }),
      ];
      expect(await listAccountsOfUser(user)).toHaveLength(3);

      for (const [index, accountId] of ids.entries()) {
        await withAccount(accountId, (tx) =>
          tx.delete(memberships).where(eq(memberships.userId, user)),
        );
        const left = await listAccountsOfUser(user);
        expect(left.map((row) => row.accountId).sort()).toEqual(ids.slice(index + 1).sort());
      }
      expect(await listAccountsOfUser(user)).toEqual([]);
    });

    it('список не зависит от аккаунтов других пользователей', async () => {
      const user = await newUser('solo@example.test');
      const own = await createAccountWithOwner({ ownerUserId: user, name: 'Свой' });

      expect(await listAccountsOfUser(user)).toEqual([
        { accountId: own, name: 'Свой', role: 'owner' },
      ]);
    });

    it('createAccountWithOwner для несуществующего пользователя: ничего не остаётся', async () => {
      const ghost = '88888888-8888-4888-8888-888888888888';
      const accountsBefore = await database.db.select({ id: accounts.id }).from(accounts);

      const error = await rejectionOf(
        createAccountWithOwner({ ownerUserId: ghost, name: 'Призрак' }),
      );

      expect(error).toBeInstanceOf(DatabaseError);
      expect(await database.db.select({ id: accounts.id }).from(accounts)).toHaveLength(
        accountsBefore.length,
      );
      expect(
        await database.db.select().from(userAccounts).where(eq(userAccounts.userId, ghost)),
      ).toEqual([]);
    });
  });

  // ---------- Сессии после удаления членства ----------

  describe('сессии: удаление членства', () => {
    it('обнуляет текущий аккаунт только у сессий этого аккаунта; другие сессии не тронуты', async () => {
      const user = 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4';
      const colleague = 'c5c5c5c5-c5c5-4c5c-8c5c-c5c5c5c5c5c5';
      await database.db.insert(users).values([
        { id: user, email: 'sess@example.test', passwordHash: 'H' },
        { id: colleague, email: 'coll@example.test', passwordHash: 'H' },
      ]);
      const leaving = await createAccountWithOwner({ ownerUserId: colleague, name: 'Уходит' });
      const staying = await createAccountWithOwner({ ownerUserId: user, name: 'Остаётся' });
      await withAccount(leaving, async (tx) => {
        await tx.insert(memberships).values({ accountId: leaving, userId: user, role: 'member' });
        await tx.insert(userAccounts).values({ userId: user, accountId: leaving });
      });
      const expiresAt = new Date(Date.now() + 60_000);
      await withoutAccount((tx) =>
        tx.insert(sessions).values([
          { idHash: 'T-S1', userId: user, currentAccountId: leaving, expiresAt },
          { idHash: 'T-S2', userId: user, currentAccountId: leaving, expiresAt },
          { idHash: 'T-S3', userId: user, currentAccountId: staying, expiresAt },
          { idHash: 'T-S4', userId: user, currentAccountId: null, expiresAt },
          { idHash: 'T-S5', userId: colleague, currentAccountId: leaving, expiresAt },
        ]),
      );

      await withAccount(leaving, (tx) =>
        tx.delete(memberships).where(eq(memberships.userId, user)),
      );

      const rows = await database.db
        .select({
          idHash: sessions.idHash,
          userId: sessions.userId,
          currentAccountId: sessions.currentAccountId,
        })
        .from(sessions)
        .where(sql`${sessions.idHash} like 'T-S%'`)
        .orderBy(sessions.idHash);
      expect(rows).toEqual([
        { idHash: 'T-S1', userId: user, currentAccountId: null },
        { idHash: 'T-S2', userId: user, currentAccountId: null },
        { idHash: 'T-S3', userId: user, currentAccountId: staying },
        { idHash: 'T-S4', userId: user, currentAccountId: null },
        { idHash: 'T-S5', userId: colleague, currentAccountId: leaving },
      ]);
      expect(await listAccountsOfUser(user)).toEqual([
        { accountId: staying, name: 'Остаётся', role: 'owner' },
      ]);
    });

    it('после удаления членства записать этот аккаунт в сессию снова нельзя: 23503', async () => {
      const [row] = await database.db
        .select({ accountId: userAccounts.accountId })
        .from(userAccounts)
        .where(eq(userAccounts.userId, userA));
      expect(row?.accountId).toBe(accountA);
      const user = 'c6c6c6c6-c6c6-4c6c-8c6c-c6c6c6c6c6c6';
      await database.db
        .insert(users)
        .values({ id: user, email: 's6@example.test', passwordHash: 'H' });
      await withAccount(accountA, async (tx) => {
        await tx.insert(memberships).values({ accountId: accountA, userId: user, role: 'member' });
        await tx.insert(userAccounts).values({ userId: user, accountId: accountA });
      });
      await withAccount(accountA, (tx) =>
        tx.delete(memberships).where(eq(memberships.userId, user)),
      );

      const error = await rejectionOf(
        withoutAccount((tx) =>
          tx.insert(sessions).values({
            idHash: 'T-S6',
            userId: user,
            currentAccountId: accountA,
            expiresAt: new Date(Date.now() + 60_000),
          }),
        ),
      );

      expect(postgresCode(error)).toBe('23503');
    });
  });

  // ---------- DatabaseError: пять кодов из настоящих запросов ----------

  describe('DatabaseError без значений параметров', () => {
    const secretEmail = 'zz-secret-mail@example.test';
    const secretHash = 'ZZ-SECRET-HASH-VALUE';
    const secretUuid = 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7';
    const secretName = 'ZZ-SECRET-ACCOUNT-NAME';
    const secretText = 'zz-secret-not-a-uuid';

    beforeAll(async () => {
      await database.db.insert(users).values({ email: secretEmail, passwordHash: 'H' });
    });

    const cases: [string, () => Promise<unknown>, string[]][] = [
      [
        '23505',
        () =>
          withoutAccount((tx) =>
            tx.insert(users).values({ email: secretEmail, passwordHash: secretHash }),
          ),
        [secretEmail, secretHash],
      ],
      [
        '23503',
        () =>
          withAccount(accountA, (tx) =>
            tx
              .insert(memberships)
              .values({ accountId: accountA, userId: secretUuid, role: 'member' }),
          ),
        [secretUuid],
      ],
      [
        '42501',
        () =>
          withoutAccount((tx) => tx.insert(accounts).values({ id: secretUuid, name: secretName })),
        [secretUuid, secretName],
      ],
      [
        '22P02',
        () => withoutAccount((tx) => tx.select().from(users).where(eq(users.id, secretText))),
        [secretText],
      ],
      [
        '25P02',
        () =>
          withAccount(accountA, async (tx) => {
            try {
              await tx.insert(accounts).values({ id: accountA, name: secretName });
            } catch {
              // проглочено нарочно
            }
            return 'успех';
          }),
        [secretName],
      ],
    ];

    it.each(cases)(
      '%s: код верный, в тексте, JSON и inspect нет значений',
      async (code, run, secrets) => {
        const error = await rejectionOf(run());

        expect(error).toBeInstanceOf(DatabaseError);
        expect(postgresCode(error)).toBe(code);
        expect(error).toMatchObject({ message: 'ошибка базы данных' });
        expect(error).not.toHaveProperty('cause');
        const text = everythingIn(error);
        for (const secret of secrets) {
          expect(text).not.toContain(secret);
          expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
        }
        expect(text).not.toMatch(/Key \(|Failed query|params:|insert into|is not present/i);
      },
    );

    describe('строка журнала', () => {
      let app: FastifyInstance | undefined;

      afterEach(async () => {
        await app?.close();
        app = undefined;
      });

      it.each(cases)('%s: в журнале есть код, нет значений', async (code, run, secrets) => {
        const logs = captureLogs();
        app = buildApp({ logLevel: 'info', logStream: logs.stream });
        app.post('/probe', async () => {
          await run();
          return { ok: true };
        });

        const response = await app.inject({ method: 'POST', url: '/probe' });

        expect(response.statusCode).toBe(500);
        expect(logs.text()).toContain(code);
        for (const secret of secrets) {
          expect(logs.text().toLowerCase()).not.toContain(secret.toLowerCase());
          expect(response.body.toLowerCase()).not.toContain(secret.toLowerCase());
        }
        expect(logs.text()).not.toMatch(/Key \(|Failed query|is not present/i);
      });
    });
  });

  // ---------- Охрана транзакции: откат частичных изменений ----------

  describe('исключение после частичных изменений откатывает всё', () => {
    it('withAccount: исключение работы после изменения и вставки, всё откатилось', async () => {
      const thrown = new Error('сбой после изменений');
      const [before] = await database.db.select().from(accounts).where(eq(accounts.id, accountA));

      const error = await rejectionOf(
        withAccount(accountA, async (tx) => {
          await tx
            .update(accounts)
            .set({ name: 'частично', balanceKopecks: 777 })
            .where(eq(accounts.id, accountA));
          await tx
            .insert(memberships)
            .values({ accountId: accountA, userId: helperA, role: 'member' });
          throw thrown;
        }),
      );

      expect(error).toBe(thrown);
      const [after] = await database.db.select().from(accounts).where(eq(accounts.id, accountA));
      expect(after).toEqual(before);
      const helperRows = await database.db
        .select()
        .from(memberships)
        .where(eq(memberships.userId, helperA));
      expect(helperRows).toEqual([]);
    });

    it('withoutAccount: ошибка базы после удачной вставки, вставка откатилась', async () => {
      const error = await rejectionOf(
        withoutAccount(async (tx) => {
          await tx.insert(users).values({ email: 'partial@example.test', passwordHash: 'H' });
          await tx.insert(users).values({ email: 'PARTIAL@example.test', passwordHash: 'H' });
        }),
      );

      expect(postgresCode(error)).toBe('23505');
      const rows = await database.db
        .select()
        .from(users)
        .where(sql`lower(${users.email}) = 'partial@example.test'`);
      expect(rows).toEqual([]);
    });

    it('после отката следующий вызов работает и фиксирует изменения', async () => {
      await rejectionOf(
        withAccount(accountA, async (tx) => {
          await tx.update(accounts).set({ name: 'откат' }).where(eq(accounts.id, accountA));
          throw new Error('сбой');
        }),
      );

      const renamed = await withAccount(accountA, (tx) =>
        tx
          .update(accounts)
          .set({ lowBalanceThresholdKopecks: 50 })
          .where(eq(accounts.id, accountA))
          .returning({ name: accounts.name }),
      );
      const created = await withoutAccount((tx) =>
        tx
          .insert(users)
          .values({ email: 'after-rollback@example.test', passwordHash: 'H' })
          .returning({ id: users.id }),
      );

      expect(renamed).toEqual([{ name: 'Аккаунт A' }]);
      expect(created).toHaveLength(1);
      const [row] = await database.db.select().from(accounts).where(eq(accounts.id, accountA));
      expect(row?.lowBalanceThresholdKopecks).toBe(50);
      expect(
        await database.db
          .select()
          .from(users)
          .where(eq(users.email, 'after-rollback@example.test')),
      ).toHaveLength(1);
    });
  });

  // ---------- service_admins ----------

  describe('service_admins: роль приложения читает, но не пишет', () => {
    beforeAll(async () => {
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`set local role saas_owner`);
        await tx.insert(serviceAdmins).values({ userId: userA });
      });
    });

    it('чтение работает и в withAccount, и в withoutAccount', async () => {
      const inAccount = await withAccount(accountB, (tx) =>
        tx.select({ userId: serviceAdmins.userId }).from(serviceAdmins),
      );
      const without = await withoutAccount((tx) =>
        tx.select({ userId: serviceAdmins.userId }).from(serviceAdmins),
      );

      expect(inAccount).toEqual([{ userId: userA }]);
      expect(without).toEqual([{ userId: userA }]);
    });

    it.each([
      [
        'вставка',
        () => withAccount(accountB, (tx) => tx.insert(serviceAdmins).values({ userId: userB })),
      ],
      [
        'изменение',
        () =>
          withAccount(accountB, (tx) =>
            tx.update(serviceAdmins).set({ userId: userB }).where(eq(serviceAdmins.userId, userA)),
          ),
      ],
      [
        'удаление',
        () =>
          withAccount(accountB, (tx) =>
            tx.delete(serviceAdmins).where(eq(serviceAdmins.userId, userA)),
          ),
      ],
      [
        'вставка с ON CONFLICT DO NOTHING',
        () =>
          withoutAccount((tx) =>
            tx.insert(serviceAdmins).values({ userId: userB }).onConflictDoNothing(),
          ),
      ],
    ] as const)(
      '%s из withAccount / withoutAccount: 42501, список не изменился',
      async (_name, run) => {
        const error = await rejectionOf(run());

        expect(postgresCode(error)).toBe(INSUFFICIENT_PRIVILEGE);
        expect(await database.db.select().from(serviceAdmins)).toEqual([{ userId: userA }]);
      },
    );
  });
});
