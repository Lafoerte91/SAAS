import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { generateSiteKey } from '@saas/shared';
import {
  accounts,
  DatabaseError,
  siteKeys,
  sites,
  visits,
  widgetStatsDaily,
  withAccount,
  withoutAccount,
} from '../src/db/index.ts';
import { createVisit } from '../src/modules/widget/visits.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-022: таблицы visits, widget_stats_daily и указатель site_keys на уровне базы.
// RLS: другой аккаунт не видит и не меняет чужие визиты и счётчики.

let database: ProductTestDatabase;
const accountA = randomUUID();
const accountB = randomUUID();
const siteOfA = randomUUID();
const siteOfB = randomUUID();
const keyOfB = generateSiteKey();

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (rejected: unknown) => rejected,
  );
}

function codeOf(error: unknown): { code: string | undefined; constraint: string | undefined } {
  return error instanceof DatabaseError
    ? { code: error.code, constraint: error.constraint }
    : { code: undefined, constraint: undefined };
}

const visitOf = (accountId: string, siteId: string, code: string) => ({
  accountId,
  siteId,
  platform: 'telegram' as const,
  code,
  pageUrl: 'https://site.ru/',
  expiresAt: new Date(Date.now() + 1000),
});

beforeAll(async () => {
  database = await createProductTestDatabase();
  // Строки кладёт суперпользователь: он обходит RLS.
  await database.db.insert(accounts).values([
    { id: accountA, name: 'A' },
    { id: accountB, name: 'B' },
  ]);
  await database.db.insert(sites).values([
    { id: siteOfA, accountId: accountA, domain: 'a-site.ru', siteKey: generateSiteKey() },
    { id: siteOfB, accountId: accountB, domain: 'b-site.ru', siteKey: keyOfB },
  ]);
  await database.db
    .insert(siteKeys)
    .values({ siteKey: keyOfB, accountId: accountB, siteId: siteOfB });
  await database.db.insert(visits).values(visitOf(accountB, siteOfB, 'B'.repeat(16)));
  await database.db
    .insert(widgetStatsDaily)
    .values({ accountId: accountB, siteId: siteOfB, date: '2026-12-01', loads: 5 });
});

afterAll(async () => {
  await database.close();
});

describe('visits и widget_stats_daily: изоляция аккаунтов (RLS)', () => {
  it('аккаунт A не видит визиты и счётчики B', async () => {
    const seen = await withAccount(accountA, async (tx) => ({
      visits: await tx.select().from(visits),
      stats: await tx.select().from(widgetStatsDaily),
    }));
    expect(seen).toEqual({ visits: [], stats: [] });
  });

  it('без аккаунта визиты и счётчики не видны', async () => {
    const seen = await withoutAccount(async (tx) => ({
      visits: await tx.select().from(visits),
      stats: await tx.select().from(widgetStatsDaily),
    }));
    expect(seen).toEqual({ visits: [], stats: [] });
  });

  it('аккаунт A не меняет счётчики B: 0 строк', async () => {
    const updated = await withAccount(accountA, (tx) =>
      tx
        .update(widgetStatsDaily)
        .set({ loads: 1000 })
        .where(eq(widgetStatsDaily.siteId, siteOfB))
        .returning({ loads: widgetStatsDaily.loads }),
    );
    expect(updated).toEqual([]);
    const [row] = await database.db
      .select()
      .from(widgetStatsDaily)
      .where(eq(widgetStatsDaily.siteId, siteOfB));
    expect(row?.loads).toBe(5);
  });

  it('аккаунт A не вставляет визит и счётчик с account_id B', async () => {
    const visitError = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.insert(visits).values(visitOf(accountB, siteOfB, 'X'.repeat(16))),
      ),
    );
    const statsError = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx
          .insert(widgetStatsDaily)
          .values({ accountId: accountB, siteId: siteOfB, date: '2026-12-02' }),
      ),
    );
    expect(codeOf(visitError).code).toBe('42501');
    expect(codeOf(statsError).code).toBe('42501');
  });

  it('аккаунт A не привязывает визит к сайту B под своим account_id: ссылка не даёт', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.insert(visits).values(visitOf(accountA, siteOfB, 'Y'.repeat(16))),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23503', constraint: 'visits_site_fk' });
  });
});

describe('visits: код и поля', () => {
  it('код уникален в аккаунте', async () => {
    const error = await rejectionOf(
      withAccount(accountB, (tx) =>
        tx.insert(visits).values(visitOf(accountB, siteOfB, 'B'.repeat(16))),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23505', constraint: 'visits_account_code_unique' });
  });

  it('код только 16 символов A-Z a-z 0-9', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.insert(visits).values(visitOf(accountA, siteOfA, 'short-code')),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23514', constraint: 'visits_code_check' });
  });

  it('мессенджер только telegram или max', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.execute(sql`insert into visits (account_id, site_id, platform, code, page_url, expires_at)
          values (${accountA}, ${siteOfA}, 'icq', ${'Z'.repeat(16)}, 'https://a/', now())`),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23514', constraint: 'visits_platform_check' });
  });
});

describe('site_keys: указатель «ключ сайта → аккаунт и сайт»', () => {
  it('виден без аккаунта: по нему скрипт находит сайт без сессии', async () => {
    const rows = await withoutAccount((tx) =>
      tx.select().from(siteKeys).where(eq(siteKeys.siteKey, keyOfB)),
    );
    expect(rows).toEqual([{ siteKey: keyOfB, accountId: accountB, siteId: siteOfB }]);
  });

  it('указатель с чужим ключом не создать: ключ, аккаунт и сайт должны совпасть с sites', async () => {
    const error = await rejectionOf(
      withoutAccount((tx) =>
        tx
          .insert(siteKeys)
          .values({ siteKey: generateSiteKey(), accountId: accountB, siteId: siteOfB }),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23503', constraint: 'site_keys_site_fk' });
  });

  it('удаление сайта удаляет указатель, визиты и счётчики', async () => {
    const siteId = randomUUID();
    const siteKey = generateSiteKey();
    await withAccount(accountA, async (tx) => {
      await tx.insert(sites).values({ id: siteId, accountId: accountA, domain: 'del.ru', siteKey });
      await tx.insert(siteKeys).values({ siteKey, accountId: accountA, siteId });
      await tx.insert(visits).values(visitOf(accountA, siteId, 'D'.repeat(16)));
      await tx.insert(widgetStatsDaily).values({ accountId: accountA, siteId, date: '2026-12-01' });
    });
    await withAccount(accountA, (tx) => tx.delete(sites).where(eq(sites.id, siteId)));

    const left = {
      keys: await database.db.select().from(siteKeys).where(eq(siteKeys.siteId, siteId)),
      visits: await database.db.select().from(visits).where(eq(visits.siteId, siteId)),
      stats: await database.db
        .select()
        .from(widgetStatsDaily)
        .where(eq(widgetStatsDaily.siteId, siteId)),
    };
    expect(left).toEqual({ keys: [], visits: [], stats: [] });
  });
});

describe('createVisit: код визита', () => {
  const input = {
    platform: 'max' as const,
    clientId: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    yclid: null,
    referrer: null,
    landingUrl: null,
    pageUrl: 'https://a-site.ru/',
  };

  it('код совпал с существующим: берётся новый, визит создаётся', async () => {
    const taken = 'T'.repeat(16);
    await withAccount(accountA, (tx) =>
      tx.insert(visits).values(visitOf(accountA, siteOfA, taken)),
    );
    const codes = [taken, taken, 'N'.repeat(16)];

    const code = await withAccount(accountA, (tx) =>
      createVisit(tx, accountA, siteOfA, input, () => codes.shift() ?? ''),
    );

    expect(code).toBe('N'.repeat(16));
    expect(codes).toEqual([]);
  });

  it('код всё время совпадает: ошибка после нескольких попыток, лишних визитов нет', async () => {
    const taken = 'R'.repeat(16);
    await withAccount(accountA, (tx) =>
      tx.insert(visits).values(visitOf(accountA, siteOfA, taken)),
    );
    let calls = 0;

    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        createVisit(tx, accountA, siteOfA, input, () => {
          calls += 1;
          return taken;
        }),
      ),
    );

    expect(error).toBeInstanceOf(Error);
    expect(calls).toBe(5);
  });

  it('срок жизни кода: 7 дней от создания', async () => {
    const code = await withAccount(accountA, (tx) => createVisit(tx, accountA, siteOfA, input));
    const [row] = await database.db.select().from(visits).where(eq(visits.code, code));

    expect(code).toMatch(/^[A-Za-z0-9]{16}$/);
    expect((row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0)).toBe(
      7 * 24 * 60 * 60 * 1000,
    );
  });
});
