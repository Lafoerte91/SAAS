import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { emailTokens, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import { hashSecretToken, newSecretToken } from './secret-token.ts';

// Одноразовые ссылки из писем (ТЗ 6.1, требование 12 docs/security/TASK-014.md).
// В ссылке 32 случайных байта, в базе только SHA-256.

export type EmailTokenKind = 'verify' | 'reset';

// Срок ссылки: подтверждение почты 24 часа, сброс пароля 1 час (ТЗ 6.1).
const LIFETIME_SECONDS: Record<EmailTokenKind, number> = {
  verify: 24 * 60 * 60,
  reset: 60 * 60,
};

// Новая ссылка. Прежние ссылки того же вида у этого пользователя удаляются:
// действует только последнее письмо.
export async function issueEmailToken(
  tx: Transaction,
  userId: string,
  kind: EmailTokenKind,
): Promise<string> {
  const owner = checkedId(userId);
  await tx
    .delete(emailTokens)
    .where(and(eq(emailTokens.userId, owner), eq(emailTokens.kind, kind)));
  const token = newSecretToken();
  await tx.insert(emailTokens).values({
    userId: owner,
    kind,
    tokenHash: hashSecretToken(token),
    // Срок по часам базы: с ними же сравнивает useEmailToken.
    expiresAt: sql`now() + ${LIFETIME_SECONDS[kind]}::integer * interval '1 second'`,
  });
  return token;
}

// Погасить ссылку и вернуть номер пользователя. Ссылки нет, она другого вида, уже
// использована или истекла: undefined (на все случаи один ответ «ссылка недействительна»).
// Один UPDATE с условием: два одновременных запроса с одной ссылкой не пройдут оба.
export async function useEmailToken(
  tx: Transaction,
  token: string,
  kind: EmailTokenKind,
): Promise<string | undefined> {
  const [row] = await tx
    .update(emailTokens)
    .set({ usedAt: sql`now()` })
    .where(
      and(
        eq(emailTokens.tokenHash, hashSecretToken(token)),
        eq(emailTokens.kind, kind),
        isNull(emailTokens.usedAt),
        gt(emailTokens.expiresAt, sql`now()`),
      ),
    )
    .returning({ userId: emailTokens.userId });
  return row?.userId;
}

// Сколько хранить использованную или истёкшую ссылку (TASK-027). Почему не удалять сразу:
// повторный переход по ссылке в первые дни честно отвечает «ссылка недействительна»,
// а строка ничего не открывает (useEmailToken её уже не примет).
const STALE_AFTER = sql`now() - interval '7 days'`;

// Фоновая очистка: удалить до limit ссылок, использованных или истёкших больше 7 дней назад.
// Возвращает, сколько удалено. Пачкой, как deleteExpiredSessions.
export async function deleteStaleEmailTokens(tx: Transaction, limit: number): Promise<number> {
  const batch = tx
    .select({ id: emailTokens.id })
    .from(emailTokens)
    .where(or(lt(emailTokens.usedAt, STALE_AFTER), lt(emailTokens.expiresAt, STALE_AFTER)))
    .limit(limit);
  const deleted = await tx
    .delete(emailTokens)
    .where(inArray(emailTokens.id, batch))
    .returning({ id: emailTokens.id });
  return deleted.length;
}
