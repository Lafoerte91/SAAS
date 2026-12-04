import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  accounts,
  DatabaseError,
  memberships,
  userAccounts,
  users,
  withAccount,
  withoutAccount,
} from '../src/db/index.ts';
import { createAccountWithOwner, listAccountsOfUser } from '../src/modules/accounts/accounts.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-014, решение по Т-8 (вариант «а»): создание аккаунта при регистрации и список аккаунтов
// пользователя при входе работают под ролью приложения saas_app, без обхода RLS
// (без SECURITY DEFINER, BYPASSRLS и входа владельцем).

const FOREIGN_KEY_VIOLATION = '23503';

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

// Пользователь создаётся так же, как его создаст регистрация: ролью приложения, без аккаунта.
async function createUser(email: string): Promise<string> {
  const [user] = await withoutAccount((tx) =>
    tx.insert(users).values({ email, passwordHash: 'HASH' }).returning({ id: users.id }),
  );
  if (user === undefined) {
    throw new Error('пользователь не создан');
  }
  return user.id;
}

describe('аккаунты: создание и список аккаунтов пользователя', () => {
  let database: ProductTestDatabase;

  beforeAll(async () => {
    database = await createProductTestDatabase();
  });

  afterAll(async () => {
    await database.close();
  });

  it('создание аккаунта: аккаунт, членство владельца и указатель в одной транзакции', async () => {
    const owner = await createUser('owner@example.test');

    const accountId = await createAccountWithOwner({ ownerUserId: owner, name: 'Компания' });

    // Проверяет суперпользователь: он видит всё.
    const [account] = await database.db.select().from(accounts).where(eq(accounts.id, accountId));
    const members = await database.db
      .select({ userId: memberships.userId, role: memberships.role })
      .from(memberships)
      .where(eq(memberships.accountId, accountId));
    const pointers = await database.db
      .select({ userId: userAccounts.userId })
      .from(userAccounts)
      .where(eq(userAccounts.accountId, accountId));
    expect(account?.name).toBe('Компания');
    expect(account?.balanceKopecks).toBe(0);
    expect(members).toEqual([{ userId: owner, role: 'owner' }]);
    expect(pointers).toEqual([{ userId: owner }]);
  });

  it('все запросы создания шли ролью приложения через withAccount нового аккаунта', async () => {
    const owner = await createUser('second@example.test');
    const start = database.queries.length;

    const accountId = await createAccountWithOwner({ ownerUserId: owner, name: 'Вторая' });

    const issued = database.queries.slice(start);
    expect(issued[0]?.sql).toMatch(/set local role saas_app/i);
    expect(issued[1]?.sql).toBe("select set_config('app.account_id', $1, true)");
    expect(issued[1]?.params).toEqual([accountId]);
    expect(issued.some((query) => /bypass|security definer|reset role/i.test(query.sql))).toBe(
      false,
    );
  });

  it('создание откатывается целиком, если указатель не записался', async () => {
    const before = await database.db.select({ id: accounts.id }).from(accounts);

    // Несуществующий пользователь: членство не пройдёт внешний ключ, аккаунт не должен остаться.
    const error = await rejectionOf(
      createAccountWithOwner({
        ownerUserId: '99999999-9999-4999-8999-999999999999',
        name: 'Сирота',
      }),
    );

    expect(postgresCode(error)).toBe(FOREIGN_KEY_VIOLATION);
    const after = await database.db.select({ id: accounts.id }).from(accounts);
    expect(after).toHaveLength(before.length);
  });

  describe('список аккаунтов пользователя', () => {
    let alice: string;
    let bob: string;
    let lonely: string;
    let aliceAccount: string;
    let bobAccount: string;

    beforeAll(async () => {
      alice = await createUser('alice@example.test');
      bob = await createUser('bob@example.test');
      lonely = await createUser('lonely@example.test');
      aliceAccount = await createAccountWithOwner({ ownerUserId: alice, name: 'Алиса и Ко' });
      bobAccount = await createAccountWithOwner({ ownerUserId: bob, name: 'Боб и Ко' });
      // Боб приглашает Алису сотрудником: членство и указатель пишутся в аккаунте Боба.
      await withAccount(bobAccount, async (tx) => {
        await tx
          .insert(memberships)
          .values({ accountId: bobAccount, userId: alice, role: 'member' });
        await tx.insert(userAccounts).values({ userId: alice, accountId: bobAccount });
      });
    });

    it('показывает все аккаунты пользователя с названием и ролью', async () => {
      const list = await listAccountsOfUser(alice);

      expect(list).toEqual(
        expect.arrayContaining([
          { accountId: aliceAccount, name: 'Алиса и Ко', role: 'owner' },
          { accountId: bobAccount, name: 'Боб и Ко', role: 'member' },
        ]),
      );
      expect(list).toHaveLength(2);
    });

    it('не показывает чужие аккаунты', async () => {
      expect(await listAccountsOfUser(bob)).toEqual([
        { accountId: bobAccount, name: 'Боб и Ко', role: 'owner' },
      ]);
    });

    it('пользователь без аккаунтов получает пустой список', async () => {
      expect(await listAccountsOfUser(lonely)).toEqual([]);
    });

    it('указатель на аккаунт, где пользователь не состоит, записать нельзя', async () => {
      const error = await rejectionOf(
        withoutAccount((tx) =>
          tx.insert(userAccounts).values({ userId: lonely, accountId: bobAccount }),
        ),
      );

      expect(postgresCode(error)).toBe(FOREIGN_KEY_VIOLATION);
      expect(await listAccountsOfUser(lonely)).toEqual([]);
    });

    it('удаление членства удаляет и указатель: аккаунт пропадает из списка', async () => {
      await withAccount(bobAccount, (tx) =>
        tx.delete(memberships).where(eq(memberships.userId, alice)),
      );

      expect(await listAccountsOfUser(alice)).toEqual([
        { accountId: aliceAccount, name: 'Алиса и Ко', role: 'owner' },
      ]);
    });
  });
});
