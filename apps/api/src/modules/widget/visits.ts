import { sql } from 'drizzle-orm';
import { generateVisitCode, type VisitInput } from '@saas/shared';
import { visits, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Визиты (ТЗ 7.5, TASK-022). Таблица visits принадлежит этому модулю.

// Сколько раз пробовать новый код, если он совпал с уже существующим в аккаунте.
// 62^16 вариантов: совпадение почти невозможно, пять попыток с огромным запасом.
const CODE_ATTEMPTS = 5;

// Создать визит и вернуть его код. Код живёт 7 дней (ТЗ 7.5).
// Совпадение кода: ON CONFLICT DO NOTHING ничего не вставляет, и берётся новый код.
// Почему не ловить ошибку 23505: в PostgreSQL ошибка прерывает всю транзакцию,
// а DO NOTHING оставляет её рабочей.
export async function createVisit(
  tx: Transaction,
  accountId: string,
  siteId: string,
  input: VisitInput,
  newCode: () => string = generateVisitCode,
): Promise<string> {
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
    const [row] = await tx
      .insert(visits)
      .values({
        accountId: checkedId(accountId),
        siteId: checkedId(siteId),
        platform: input.platform,
        code: newCode(),
        clientIdYm: input.clientId,
        utmSource: input.utmSource,
        utmMedium: input.utmMedium,
        utmCampaign: input.utmCampaign,
        utmContent: input.utmContent,
        utmTerm: input.utmTerm,
        yclid: input.yclid,
        referrer: input.referrer,
        landingUrl: input.landingUrl,
        pageUrl: input.pageUrl,
        expiresAt: sql`now() + interval '7 days'`,
      })
      .onConflictDoNothing({ target: [visits.accountId, visits.code] })
      .returning({ code: visits.code });
    if (row !== undefined) {
      return row.code;
    }
  }
  throw new Error('код визита не создан: все попытки совпали с существующими кодами');
}
