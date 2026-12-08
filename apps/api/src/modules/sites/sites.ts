import { and, asc, count, eq, inArray, ne, sql } from 'drizzle-orm';
import { generateSiteKey, type Site } from '@saas/shared';
import { siteKeys, sites, type Transaction } from '../../db/index.ts';
import { checkedId } from '../../ids.ts';
import { insertDefaultWidgetSettings } from '../widget/settings.ts';

// Сайты клиента (ТЗ 6.2, TASK-021). Таблица sites принадлежит этому модулю.
// Все функции получают account_id из сессии и ограничивают им выборку (ТЗ 11),
// поверх этого строки другого аккаунта отсекает RLS.

// Предел сайтов на аккаунт. Почему он есть: каждый сайт это строка настроек и ключ,
// без предела одна учётная запись могла бы создать их сколько угодно.
export const MAX_SITES_PER_ACCOUNT = 50;

// Сайт считается установленным, если скрипт присылал сигнал за последние 7 дней.
// Почему не «сигнал был хоть раз»: если клиент убрал код с сайта, статус должен это показать.
const INSTALLED_WITHIN_MS = 7 * 24 * 60 * 60 * 1000;

const siteColumns = {
  id: sites.id,
  domain: sites.domain,
  siteKey: sites.siteKey,
  metrikaCounterId: sites.metrikaCounterId,
  lastSeenAt: sites.lastSeenAt,
  createdAt: sites.createdAt,
};

type SiteRow = {
  id: string;
  domain: string;
  siteKey: string;
  metrikaCounterId: string | null;
  lastSeenAt: Date | null;
  createdAt: Date;
};

export type SiteInput = { domain: string; metrikaCounterId: string | null };

export function toSite(row: SiteRow, now: number = Date.now()): Site {
  const lastSeen = row.lastSeenAt?.getTime();
  const installed = lastSeen !== undefined && now - lastSeen < INSTALLED_WITHIN_MS;
  return {
    id: row.id,
    domain: row.domain,
    siteKey: row.siteKey,
    metrikaCounterId: row.metrikaCounterId,
    installation: {
      status: installed ? 'installed' : 'not_found',
      lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    },
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listSites(tx: Transaction, accountId: string): Promise<Site[]> {
  const rows = await tx
    .select(siteColumns)
    .from(sites)
    .where(eq(sites.accountId, checkedId(accountId)))
    .orderBy(asc(sites.createdAt), asc(sites.domain));
  return rows.map((row) => toSite(row));
}

export async function findSite(
  tx: Transaction,
  accountId: string,
  siteId: string,
): Promise<Site | undefined> {
  const [row] = await tx.select(siteColumns).from(sites).where(ownSite(accountId, siteId));
  return row === undefined ? undefined : toSite(row);
}

export type CreateSiteResult = Site | 'limit_reached' | 'domain_taken';

// Новый сайт и его настройки виджета по умолчанию, одной транзакцией (tx).
export async function createSite(
  tx: Transaction,
  accountId: string,
  input: SiteInput,
): Promise<CreateSiteResult> {
  const account = checkedId(accountId);
  // Блокировка на время транзакции по номеру аккаунта. Почему: без неё два одновременных
  // запроса оба насчитали бы 49 сайтов и оба добавили бы свой, предел был бы превышен.
  // Значение уходит параметром запроса, не склейкой строки.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`sites:${account}`}))`);
  const [total] = await tx
    .select({ value: count() })
    .from(sites)
    .where(eq(sites.accountId, account));
  if ((total?.value ?? 0) >= MAX_SITES_PER_ACCOUNT) {
    return 'limit_reached';
  }
  if (await domainTaken(tx, account, input.domain)) {
    return 'domain_taken';
  }
  const [row] = await tx
    .insert(sites)
    .values({
      accountId: account,
      domain: input.domain,
      siteKey: generateSiteKey(),
      metrikaCounterId: input.metrikaCounterId,
    })
    .returning(siteColumns);
  if (row === undefined) {
    throw new Error('сайт не создан');
  }
  // Указатель ключа для публичных адресов виджета (TASK-022): в той же транзакции,
  // сайт без указателя не появится.
  await tx.insert(siteKeys).values({ siteKey: row.siteKey, accountId: account, siteId: row.id });
  await insertDefaultWidgetSettings(tx, account, row.id);
  return toSite(row);
}

// Изменить домен и счётчик. undefined: сайта нет в этом аккаунте.
export async function updateSite(
  tx: Transaction,
  accountId: string,
  siteId: string,
  input: SiteInput,
): Promise<Site | undefined | 'domain_taken'> {
  if (await domainTaken(tx, checkedId(accountId), input.domain, checkedId(siteId))) {
    return 'domain_taken';
  }
  const [row] = await tx
    .update(sites)
    .set({ domain: input.domain, metrikaCounterId: input.metrikaCounterId })
    .where(ownSite(accountId, siteId))
    .returning(siteColumns);
  return row === undefined ? undefined : toSite(row);
}

// Удалить сайт; настройки виджета удаляет база каскадом. false: сайта нет в этом аккаунте.
export async function deleteSite(
  tx: Transaction,
  accountId: string,
  siteId: string,
): Promise<boolean> {
  const deleted = await tx
    .delete(sites)
    .where(ownSite(accountId, siteId))
    .returning({ id: sites.id });
  return deleted.length > 0;
}

// Какие из номеров сайтов есть в этом аккаунте (TASK-024: привязка бота к сайтам).
export async function existingSiteIds(
  tx: Transaction,
  accountId: string,
  siteIds: string[],
): Promise<string[]> {
  if (siteIds.length === 0) {
    return [];
  }
  const rows = await tx
    .select({ id: sites.id })
    .from(sites)
    .where(
      and(eq(sites.accountId, checkedId(accountId)), inArray(sites.id, siteIds.map(checkedId))),
    );
  return rows.map((row) => row.id);
}

function ownSite(accountId: string, siteId: string) {
  return and(eq(sites.accountId, checkedId(accountId)), eq(sites.id, checkedId(siteId)));
}

// Есть ли в аккаунте другой сайт с этим доменом. Проверка до записи, чтобы ответить
// понятной ошибкой; одновременную запись ловит уникальный ключ (account_id, domain).
async function domainTaken(
  tx: Transaction,
  accountId: string,
  domain: string,
  exceptSiteId?: string,
): Promise<boolean> {
  const conditions = [eq(sites.accountId, accountId), eq(sites.domain, domain)];
  if (exceptSiteId !== undefined) {
    conditions.push(ne(sites.id, exceptSiteId));
  }
  const [row] = await tx
    .select({ id: sites.id })
    .from(sites)
    .where(and(...conditions));
  return row !== undefined;
}
