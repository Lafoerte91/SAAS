import { and, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { sessions, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import { hashSecretToken, newSecretToken, secretTokenSchema } from './secret-token.ts';

// Сессии входа (ТЗ 6.1, требования 5-8 docs/security/TASK-014.md).
// Идентификатор сессии: 32 случайных байта в cookie, в базе только его SHA-256.
// Сессия читается из базы на каждом запросе: ни данных аккаунта, ни кэша в памяти.

// Префикс __Host-: браузер примет такую cookie только с Secure, Path=/ и без Domain,
// то есть её нельзя подложить с поддомена или по HTTP.
const COOKIE_NAME = '__Host-session';
const LIFETIME_SECONDS = 30 * 24 * 60 * 60;
// SameSite=Lax: cookie не уходит с изменяющими запросами с чужих сайтов (ТЗ 11).
const COOKIE_FLAGS = 'Path=/; HttpOnly; Secure; SameSite=Lax';

export function sessionCookie(sessionId: string): string {
  return `${COOKIE_NAME}=${sessionId}; Max-Age=${LIFETIME_SECONDS}; ${COOKIE_FLAGS}`;
}

export function clearedSessionCookie(): string {
  return `${COOKIE_NAME}=; Max-Age=0; ${COOKIE_FLAGS}`;
}

// Идентификатор сессии из заголовка Cookie. Нет cookie или значение не того вида: undefined.
// Почему разбор свой, а не пакет cookie-плагина: нужна одна cookie, разбор в несколько строк.
export function sessionIdFromCookieHeader(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator !== -1 && part.slice(0, separator).trim() === COOKIE_NAME) {
      const parsed = secretTokenSchema.safeParse(part.slice(separator + 1).trim());
      return parsed.success ? parsed.data : undefined;
    }
  }
  return undefined;
}

export type ActiveSession = {
  idHash: string;
  userId: string;
  currentAccountId: string | null;
};

// Новая сессия. Возвращает идентификатор для cookie; в базу идёт только его хеш.
export async function insertSession(
  tx: Transaction,
  userId: string,
  currentAccountId: string | null,
): Promise<string> {
  const sessionId = newSecretToken();
  await tx.insert(sessions).values({
    idHash: hashSecretToken(sessionId),
    userId: checkedId(userId),
    currentAccountId: currentAccountId === null ? null : checkedId(currentAccountId),
    // Срок по часам базы: с ними же сравнивает findActiveSession.
    expiresAt: sql`now() + ${LIFETIME_SECONDS}::integer * interval '1 second'`,
  });
  return sessionId;
}

// Действующая сессия по идентификатору из cookie: есть строка и срок не истёк.
export async function findActiveSession(
  tx: Transaction,
  sessionId: string,
): Promise<ActiveSession | undefined> {
  const idHash = hashSecretToken(sessionId);
  const [row] = await tx
    .select({ userId: sessions.userId, currentAccountId: sessions.currentAccountId })
    .from(sessions)
    .where(and(eq(sessions.idHash, idHash), gt(sessions.expiresAt, sql`now()`)));
  return row === undefined ? undefined : { idHash, ...row };
}

export async function deleteSession(tx: Transaction, sessionId: string): Promise<void> {
  await tx.delete(sessions).where(eq(sessions.idHash, hashSecretToken(sessionId)));
}

// Все сессии пользователя: при сбросе пароля (требование 6).
export async function deleteUserSessions(tx: Transaction, userId: string): Promise<void> {
  await tx.delete(sessions).where(eq(sessions.userId, checkedId(userId)));
}

// Фоновая очистка (TASK-027): удалить до limit истёкших сессий. Возвращает, сколько удалено.
// Пачкой через подзапрос с LIMIT: у DELETE в PostgreSQL своего LIMIT нет, а без предела
// одна транзакция могла бы держать блокировки на миллионах строк.
// Хеши сессий из базы не возвращаются: нужно только число строк.
export async function deleteExpiredSessions(tx: Transaction, limit: number): Promise<number> {
  const batch = tx
    .select({ idHash: sessions.idHash })
    .from(sessions)
    .where(lt(sessions.expiresAt, sql`now()`))
    .limit(limit);
  const deleted = await tx
    .delete(sessions)
    .where(inArray(sessions.idHash, batch))
    .returning({ one: sql<number>`1` });
  return deleted.length;
}

// Сменить текущий аккаунт сессии. Ссылка в базе (sessions → user_accounts) не даст
// записать аккаунт, где пользователь не состоит: ошибка 23503.
export async function setCurrentAccount(
  tx: Transaction,
  idHash: string,
  accountId: string | null,
): Promise<void> {
  await tx
    .update(sessions)
    .set({ currentAccountId: accountId === null ? null : checkedId(accountId) })
    .where(eq(sessions.idHash, idHash));
}
