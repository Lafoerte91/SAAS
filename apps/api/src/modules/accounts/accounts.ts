import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  accounts,
  memberships,
  userAccounts,
  withAccount,
  withoutAccount,
} from '../../db/index.ts';

// Аккаунты: создание при регистрации и список аккаунтов пользователя при входе (TASK-014).
// Оба действия идут обычным путём приложения, без обхода RLS: без SECURITY DEFINER,
// без роли с BYPASSRLS и без входа владельцем (решение по Т-8, вариант «а»).

export type AccountOfUser = {
  accountId: string;
  name: string;
  // owner или member: в базе это ограничено проверкой memberships_role_check.
  role: 'owner' | 'member';
};

// Создать аккаунт, где пользователь ownerUserId владелец. Возвращает номер нового аккаунта.
// Как это проходит политику RLS: номер аккаунта создаём сами (случайный UUID) и открываем
// withAccount с этим номером. Внутри транзакции политика пропускает строки только этого
// аккаунта: сам аккаунт, членство владельца. Указатель (без политики) пишется в той же
// транзакции: аккаунт, членство и указатель появляются вместе или не появляются вовсе.
export async function createAccountWithOwner(input: {
  ownerUserId: string;
  name: string;
}): Promise<string> {
  const accountId = randomUUID();
  return withAccount(accountId, async (tx) => {
    await tx.insert(accounts).values({ id: accountId, name: input.name });
    await tx.insert(memberships).values({ accountId, userId: input.ownerUserId, role: 'owner' });
    await tx.insert(userAccounts).values({ userId: input.ownerUserId, accountId });
    return accountId;
  });
}

// Аккаунты пользователя для входа и переключателя в шапке кабинета.
// Шаг 1: номера аккаунтов из указателя (аккаунт ещё не выбран, поэтому withoutAccount).
// Шаг 2: название и роль каждого читаются через withAccount(номер), то есть под политикой.
// Если указатель и членство разошлись, аккаунт в список не попадает: членство не найдётся.
export async function listAccountsOfUser(userId: string): Promise<AccountOfUser[]> {
  const pointers = await withoutAccount((tx) =>
    tx
      .select({ accountId: userAccounts.accountId })
      .from(userAccounts)
      .where(eq(userAccounts.userId, userId)),
  );

  const result: AccountOfUser[] = [];
  for (const { accountId } of pointers) {
    const account = await readAccountOfUser(accountId, userId);
    if (account !== undefined) {
      result.push(account);
    }
  }
  return result;
}

async function readAccountOfUser(
  accountId: string,
  userId: string,
): Promise<AccountOfUser | undefined> {
  const [row] = await withAccount(accountId, (tx) =>
    tx
      .select({ accountId: accounts.id, name: accounts.name, role: memberships.role })
      .from(accounts)
      .innerJoin(memberships, eq(memberships.accountId, accounts.id))
      .where(eq(memberships.userId, userId)),
  );
  return row;
}
