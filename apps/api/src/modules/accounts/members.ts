import { memberships, userAccounts, withAccount, withoutAccount } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import { listAccountsOfUser, readRoleInAccount, type AccountOfUser } from './accounts.ts';
import { findUserByEmail, insertUserIfEmailFree, markEmailVerified } from './users.ts';

// Сотрудник в существующем аккаунте (TASK-029). Нужен команде add-member: приглашений
// в первой версии нет, второго человека в аккаунт клиента добавляет поддержка вручную.
// Почта на входе уже нормализована схемой emailSchema.

// Аккаунты, где пользователь с этой почтой владелец. undefined: такого пользователя нет.
export async function listAccountsOwnedBy(email: string): Promise<AccountOfUser[] | undefined> {
  const owner = await withoutAccount((tx) => findUserByEmail(tx, email));
  if (owner === undefined) {
    return undefined;
  }
  const accounts = await listAccountsOfUser(owner.id);
  return accounts.filter((account) => account.role === 'owner');
}

export async function isEmailRegistered(email: string): Promise<boolean> {
  const user = await withoutAccount((tx) => findUserByEmail(tx, email));
  return user !== undefined;
}

export type AddMemberResult =
  | { kind: 'added'; userCreated: boolean }
  // Уже состоит в аккаунте: ничего не менялось, role — его прежняя роль.
  | { kind: 'already-member'; role: AccountOfUser['role'] }
  // Пользователя нет, а хеш пароля для нового не передан.
  | { kind: 'no-user' }
  // Пользователь есть, но почта не подтверждена: ничего не записано.
  | { kind: 'not-verified' };

// Добавить пользователя с почтой email в аккаунт accountId с ролью member.
// Пользователя нет и передан newPasswordHash: он создаётся с подтверждённой почтой.
// Своего аккаунта ему не создаётся: у него сразу есть этот, поэтому и вход
// (ensureAccountOfUser) свой аккаунт не досоздаст.
// Почему одна транзакция withAccount: пользователь, членство и указатель появляются вместе.
// Иначе при сбое между шагами остался бы пользователь без аккаунта, и при первом входе
// ensureAccountOfUser создал бы ему собственный аккаунт.
// Таблица users без политики по аккаунту, поэтому пишется и внутри withAccount.
// Роль всегда member: другой роли эта функция не принимает.
export async function addMemberToAccount(input: {
  accountId: string;
  email: string;
  newPasswordHash: string | undefined;
}): Promise<AddMemberResult> {
  const accountId = checkedId(input.accountId);
  return withAccount(accountId, async (tx) => {
    const existing = await findUserByEmail(tx, input.email);
    // Почта не подтверждена: такой пользователь войти не сможет (вход отвечает 403),
    // а запись с чужой почтой мог завести посторонний со своим паролем (регистрация на сайте).
    // Поэтому не привязываем, почту не подтверждаем и пароль не трогаем.
    if (existing !== undefined && !existing.emailVerified) {
      return { kind: 'not-verified' };
    }
    let userId = existing?.id;
    let userCreated = false;
    if (userId === undefined) {
      if (input.newPasswordHash === undefined) {
        return { kind: 'no-user' };
      }
      userId = await insertUserIfEmailFree(tx, {
        email: input.email,
        passwordHash: input.newPasswordHash,
      });
      if (userId === undefined) {
        // Почту заняли между поиском и вставкой: такого пользователя не трогаем,
        // повторный запуск команды просто привяжет его.
        return { kind: 'no-user' };
      }
      await markEmailVerified(tx, userId);
      userCreated = true;
    }

    const role = await readRoleInAccount(tx, userId);
    if (role !== undefined) {
      return { kind: 'already-member', role };
    }
    await tx.insert(memberships).values({ accountId, userId, role: 'member' });
    await tx.insert(userAccounts).values({ userId, accountId });
    return { kind: 'added', userCreated };
  });
}
