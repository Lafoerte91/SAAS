import { and, eq, gt, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { generateVisitCode, visitCodeSchema, type VisitInput } from '@saas/shared';
import { visits, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import { linkedVisitIds } from '../conversations/linked-visits.ts';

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

// Действующий визит по коду (TASK-024, /start в боте). Ищется только внутри аккаунта бота
// по паре (account_id, code), как требует TASK-022: код уникален в аккаунте, а не в сервисе.
// Истёкший визит (старше 7 дней) не находится. Неверный по виду код в базу не уходит.
export async function findActiveVisit(
  tx: Transaction,
  accountId: string,
  code: string,
): Promise<{ id: string; siteId: string } | undefined> {
  if (!visitCodeSchema.safeParse(code).success) {
    return undefined;
  }
  const [row] = await tx
    .select({ id: visits.id, siteId: visits.siteId })
    .from(visits)
    .where(
      and(
        eq(visits.accountId, checkedId(accountId)),
        eq(visits.code, code),
        gt(visits.expiresAt, sql`now()`),
      ),
    );
  return row;
}

// Фоновая очистка (TASK-027): удалить до limit истёкших визитов аккаунта, кроме привязанных
// к чатам. Возвращает, сколько удалено. Пачкой через подзапрос с LIMIT (у DELETE своего
// LIMIT нет). То же правило стоит в политике базы visits_delete_expired_unlinked, и свежий
// или привязанный визит она не даст удалить в любом случае. Здесь условие повторено, чтобы
// привязанные визиты не занимали место в пачке: иначе пачка из одних привязанных
// не удаляла бы ничего, и очистка стояла бы на месте.
export async function deleteExpiredVisits(
  tx: Transaction,
  accountId: string,
  limit: number,
): Promise<number> {
  const account = checkedId(accountId);
  const batch = tx
    .select({ id: visits.id })
    .from(visits)
    .where(
      and(
        eq(visits.accountId, account),
        lt(visits.expiresAt, sql`now()`),
        notInArray(visits.id, linkedVisitIds(tx, account)),
      ),
    )
    .limit(limit);
  const deleted = await tx
    .delete(visits)
    .where(and(eq(visits.accountId, account), inArray(visits.id, batch)))
    .returning({ id: visits.id });
  return deleted.length;
}

// Удаление бота (TASK-033): удалить визиты его чатов (список даёт модуль чатов,
// lockChatsAndListVisitsOnlyOfBot). Свежий привязанный визит политика базы
// visits_delete_expired_unlinked пускает, только пока у бота есть отметка удаления, то есть
// внутри транзакции удаления бота. Удалилось не всё: ошибка, и вся транзакция откатывается,
// чтобы бот не исчез, оставив визиты.
export async function deleteVisitsOfDeletedBot(
  tx: Transaction,
  accountId: string,
  visitIds: string[],
): Promise<void> {
  if (visitIds.length === 0) {
    return;
  }
  const deleted = await tx
    .delete(visits)
    .where(
      and(eq(visits.accountId, checkedId(accountId)), inArray(visits.id, visitIds.map(checkedId))),
    )
    .returning({ id: visits.id });
  if (deleted.length !== new Set(visitIds).size) {
    throw new Error('визиты удаляемого бота удалены не все');
  }
}

// Визит для кабинета (TASK-025, «Откуда пришёл»): поля как прислал посетитель.
export type VisitDetails = {
  id: string;
  siteId: string;
  clientIdYm: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  yclid: string | null;
  referrer: string | null;
  landingUrl: string | null;
  pageUrl: string;
  createdAt: Date;
};

// Визиты по номерам внутри аккаунта. Код визита не отдаётся: кабинету он не нужен.
export async function readVisits(
  tx: Transaction,
  accountId: string,
  visitIds: string[],
): Promise<VisitDetails[]> {
  if (visitIds.length === 0) {
    return [];
  }
  return tx
    .select({
      id: visits.id,
      siteId: visits.siteId,
      clientIdYm: visits.clientIdYm,
      utmSource: visits.utmSource,
      utmMedium: visits.utmMedium,
      utmCampaign: visits.utmCampaign,
      utmContent: visits.utmContent,
      utmTerm: visits.utmTerm,
      yclid: visits.yclid,
      referrer: visits.referrer,
      landingUrl: visits.landingUrl,
      pageUrl: visits.pageUrl,
      createdAt: visits.createdAt,
    })
    .from(visits)
    .where(
      and(eq(visits.accountId, checkedId(accountId)), inArray(visits.id, visitIds.map(checkedId))),
    );
}
