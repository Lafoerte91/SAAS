import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  accounts,
  memberships,
  userAccounts,
  withAccount,
  withoutAccount,
  type Transaction,
} from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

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
  const ownerId = checkedId(userId);
  const pointers = await withoutAccount((tx) =>
    tx
      .select({ accountId: userAccounts.accountId })
      .from(userAccounts)
      .where(eq(userAccounts.userId, ownerId)),
  );

  const result: AccountOfUser[] = [];
  for (const { accountId } of pointers) {
    const account = await readAccountOfUser(accountId, ownerId);
    if (account !== undefined) {
      result.push(account);
    }
  }
  return result;
}

// Название аккаунта, который создаётся при регистрации. Поля для названия в форме нет,
// человек переименует аккаунт позже.
const DEFAULT_ACCOUNT_NAME = 'Мой аккаунт';

// Аккаунты пользователя; если их нет, создаёт ему аккаунт, где он владелец.
// Зачем (требование 17 docs/security/TASK-014.md): пользователь и аккаунт создаются при
// регистрации двумя транзакциями друг за другом, вложить одну в другую нельзя.
// Если между ними был сбой, аккаунт досоздаётся здесь при входе.
// Известный предел: два одновременных первых входа одного пользователя создадут два аккаунта.
export async function ensureAccountOfUser(userId: string): Promise<AccountOfUser[]> {
  const existing = await listAccountsOfUser(userId);
  if (existing.length > 0) {
    return existing;
  }
  await createAccountWithOwner({ ownerUserId: checkedId(userId), name: DEFAULT_ACCOUNT_NAME });
  return listAccountsOfUser(userId);
}

// Роль пользователя в аккаунте текущей транзакции или undefined, если он там не состоит.
// tx: работа withAccount(номер аккаунта); политика RLS уже оставила строки только этого
// аккаунта, поэтому достаточно условия по пользователю.
export async function readRoleInAccount(
  tx: Transaction,
  userId: string,
): Promise<AccountOfUser['role'] | undefined> {
  const [row] = await tx
    .select({ role: memberships.role })
    .from(memberships)
    .where(eq(memberships.userId, checkedId(userId)));
  return row?.role;
}

// Часовой пояс аккаунта (например Europe/Moscow): по нему считаются дни в счётчиках
// виджета (TASK-022). undefined: аккаунта нет или он другой (политика RLS).
export async function readAccountTimezone(
  tx: Transaction,
  accountId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ timezone: accounts.timezone })
    .from(accounts)
    .where(eq(accounts.id, checkedId(accountId)));
  return row?.timezone;
}

// Номера всех аккаунтов, где есть участники (TASK-027): по ним фоновая очистка проходит
// аккаунт за аккаунтом через withAccount, то есть под политикой RLS. Берутся из указателя
// user_accounts (без политики, только номера), поэтому tx: работа withoutAccount.
// Известный предел: аккаунт без единого участника сюда не попадает и не чистится.
export async function listAccountIds(tx: Transaction): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ accountId: userAccounts.accountId })
    .from(userAccounts)
    .orderBy(userAccounts.accountId);
  return rows.map((row) => row.accountId);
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
