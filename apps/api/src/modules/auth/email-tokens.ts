import { and, eq, gt, isNull, sql } from 'drizzle-orm';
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
