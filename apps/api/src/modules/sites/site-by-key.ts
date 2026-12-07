import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { siteKeySchema } from '@saas/shared';
import { siteKeys, sites, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';

// Сайт для публичных адресов скрипта виджета (TASK-022). Сессии там нет:
// сайт находится только по ключу, а домен сайта служит лишь фильтром Origin.
//   Шаг 1: findSiteByKey в транзакции withoutAccount читает указатель site_keys
//          (без политики по аккаунту, как user_accounts; sites без аккаунта не видна).
//   Шаг 2: остальное в транзакции withAccount(аккаунт сайта), то есть под политикой RLS.

export type SiteOfKey = { accountId: string; siteId: string };

export type SiteForWidget = { domain: string; metrikaCounterId: string | null };

// Аккаунт и номер сайта по ключу или undefined. Неверный по виду ключ в базу не уходит.
export async function findSiteByKey(
  tx: Transaction,
  siteKey: string,
): Promise<SiteOfKey | undefined> {
  const parsed = siteKeySchema.safeParse(siteKey);
  if (!parsed.success) {
    return undefined;
  }
  const [row] = await tx
    .select({ accountId: siteKeys.accountId, siteId: siteKeys.siteId })
    .from(siteKeys)
    .where(eq(siteKeys.siteKey, parsed.data));
  return row;
}

// Домен и счётчик сайта; undefined, если сайта уже нет (удалён между шагами).
export async function readSiteForWidget(
  tx: Transaction,
  site: SiteOfKey,
): Promise<SiteForWidget | undefined> {
  const [row] = await tx
    .select({ domain: sites.domain, metrikaCounterId: sites.metrikaCounterId })
    .from(sites)
    .where(ownSite(site));
  return row;
}

// Время сигнала пишется не чаще раза в 5 минут на сайт. Почему: загрузка страницы
// это сигнал при каждом просмотре, а статусу «установлен» (7 дней) точность в минуты не нужна.
// Условие в самом UPDATE: свежая строка не переписывается, и одновременные загрузки
// не пишут её каждая.
export async function markSiteSeen(tx: Transaction, site: SiteOfKey): Promise<void> {
  await tx
    .update(sites)
    .set({ lastSeenAt: sql`now()` })
    .where(
      and(
        ownSite(site),
        or(isNull(sites.lastSeenAt), lt(sites.lastSeenAt, sql`now() - interval '5 minutes'`)),
      ),
    );
}

function ownSite(site: SiteOfKey) {
  return and(eq(sites.accountId, checkedId(site.accountId)), eq(sites.id, checkedId(site.siteId)));
}
