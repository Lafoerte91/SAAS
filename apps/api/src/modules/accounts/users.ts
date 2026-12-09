import { eq, sql } from 'drizzle-orm';
import { userReadColumns, users, withoutAccount, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Пользователи (ТЗ 4.1: таблица users принадлежит модулю accounts). Модуль auth читает
// и меняет пользователей только через эти функции.
// Функции с параметром tx работают внутри чужой работы withoutAccount: так вход
// и сброс пароля меняют пользователя и сессии одной транзакцией.
// Почта на входе уже нормализована схемой запроса: без пробелов по краям, в нижнем регистре.

export type UserInfo = { id: string; email: string; emailVerified: boolean };

export type LoginCandidate = { id: string; passwordHash: string; emailVerified: boolean };

// lower(email): так задан уникальный индекс users_email_unique, поиск идёт по нему.
function hasEmail(email: string) {
  return sql`lower(${users.email}) = ${email}`;
}

function toUserInfo(row: { id: string; email: string; emailVerifiedAt: Date | null }): UserInfo {
  return { id: row.id, email: row.email, emailVerified: row.emailVerifiedAt !== null };
}

// Создать пользователя, если почта свободна. Почта занята: undefined.
// Почему без исключения (требование 19, Н-5): ошибка 23505 внутри работы прерывает
// транзакцию, а сырую ошибку базы с почтой в тексте легко унести в журнал.
// ON CONFLICT DO NOTHING срабатывает на уникальном индексе lower(email).
// consent (TASK-032): только регистрация на сайте, где человек отметил галочку. Время согласия
// ставит база (now(), время транзакции), редакцию политики передаёт сервер из своих настроек.
// Команды поддержки (create-user, add-member) consent не передают: поля остаются пустыми.
export async function insertUserIfEmailFree(
  tx: Transaction,
  input: { email: string; passwordHash: string; consent?: { policyVersion: string | null } },
): Promise<string | undefined> {
  const { consent, ...user } = input;
  const consentColumns =
    consent === undefined
      ? {}
      : { privacyConsentAt: sql`now()`, privacyPolicyVersion: consent.policyVersion };
  const [row] = await tx
    .insert(users)
    .values({ ...user, ...consentColumns })
    .onConflictDoNothing()
    .returning({ id: users.id });
  return row?.id;
}

export async function findUserByEmail(
  tx: Transaction,
  email: string,
): Promise<UserInfo | undefined> {
  const [row] = await tx.select(userReadColumns).from(users).where(hasEmail(email));
  return row === undefined ? undefined : toUserInfo(row);
}

export async function findUserById(tx: Transaction, userId: string): Promise<UserInfo | undefined> {
  const [row] = await tx
    .select(userReadColumns)
    .from(users)
    .where(eq(users.id, checkedId(userId)));
  return row === undefined ? undefined : toUserInfo(row);
}

// Единственное место, где читается хеш пароля (требование 4): один пользователь по почте,
// только для проверки пароля при входе.
export async function findLoginCandidate(email: string): Promise<LoginCandidate | undefined> {
  const [row] = await withoutAccount((tx) =>
    tx
      .select({ id: users.id, passwordHash: users.passwordHash, verifiedAt: users.emailVerifiedAt })
      .from(users)
      .where(hasEmail(email)),
  );
  if (row === undefined) {
    return undefined;
  }
  return { id: row.id, passwordHash: row.passwordHash, emailVerified: row.verifiedAt !== null };
}

// Отметить почту подтверждённой. Уже отмеченная остаётся с прежним временем.
export async function markEmailVerified(tx: Transaction, userId: string): Promise<void> {
  await tx
    .update(users)
    .set({ emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, now())` })
    .where(eq(users.id, checkedId(userId)));
}

export async function setPasswordHash(
  tx: Transaction,
  userId: string,
  passwordHash: string,
): Promise<void> {
  await tx
    .update(users)
    .set({ passwordHash })
    .where(eq(users.id, checkedId(userId)));
}
