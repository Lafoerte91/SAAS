import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { defaultWidgetSettings, generateSiteKey } from '@saas/shared';
import { accounts, DatabaseError, sites, widgetSettings, withAccount } from '../src/db/index.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-021: таблицы sites и widget_settings на уровне базы. Row Level Security: другой аккаунт
// не видит и не меняет чужие строки; уникальность домена в аккаунте и ключа во всём сервисе.

let database: ProductTestDatabase;
const accountA = randomUUID();
const accountB = randomUUID();
const siteOfB = randomUUID();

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

beforeAll(async () => {
  database = await createProductTestDatabase();
  // Строки кладёт суперпользователь: он обходит RLS.
  await database.db.insert(accounts).values([
    { id: accountA, name: 'A' },
    { id: accountB, name: 'B' },
  ]);
  await database.db.insert(sites).values({
    id: siteOfB,
    accountId: accountB,
    domain: 'b-site.ru',
    siteKey: generateSiteKey(),
  });
  await database.db
    .insert(widgetSettings)
    .values({ siteId: siteOfB, accountId: accountB, settings: defaultWidgetSettings });
});

afterAll(async () => {
  await database.close();
});

describe('sites и widget_settings: изоляция аккаунтов (RLS)', () => {
  it('аккаунт A не видит сайт и настройки B', async () => {
    const seen = await withAccount(accountA, async (tx) => ({
      sites: await tx.select().from(sites),
      settings: await tx.select().from(widgetSettings),
    }));
    expect(seen).toEqual({ sites: [], settings: [] });
  });

  it('аккаунт A не меняет и не удаляет строки B: 0 строк', async () => {
    const changed = await withAccount(accountA, async (tx) => ({
      updated: await tx
        .update(sites)
        .set({ domain: 'evil.ru' })
        .where(eq(sites.id, siteOfB))
        .returning({ id: sites.id }),
      settings: await tx
        .update(widgetSettings)
        .set({ settings: { ...defaultWidgetSettings, style: 'strict' } })
        .where(eq(widgetSettings.siteId, siteOfB))
        .returning({ id: widgetSettings.siteId }),
      deleted: await tx.delete(sites).where(eq(sites.id, siteOfB)).returning({ id: sites.id }),
    }));
    expect(changed).toEqual({ updated: [], settings: [], deleted: [] });
    const [row] = await database.db.select().from(sites).where(eq(sites.id, siteOfB));
    expect(row?.domain).toBe('b-site.ru');
  });

  it('аккаунт A не вставляет сайт с account_id аккаунта B', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx
          .insert(sites)
          .values({ accountId: accountB, domain: 'x.ru', siteKey: generateSiteKey() }),
      ),
    );
    expect(codeOf(error).code).toBe('42501');
  });

  it('аккаунт A не вставляет настройки к сайту B под своим account_id: ссылка не даёт', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx
          .insert(widgetSettings)
          .values({ siteId: siteOfB, accountId: accountA, settings: defaultWidgetSettings }),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23503', constraint: 'widget_settings_site_fk' });
  });
});

describe('sites: уникальность и удаление', () => {
  it('домен уникален в аккаунте, у разных аккаунтов один домен можно', async () => {
    await withAccount(accountA, (tx) =>
      tx
        .insert(sites)
        .values({ accountId: accountA, domain: 'b-site.ru', siteKey: generateSiteKey() }),
    );
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx
          .insert(sites)
          .values({ accountId: accountA, domain: 'b-site.ru', siteKey: generateSiteKey() }),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23505', constraint: 'sites_account_domain_unique' });
  });

  it('ключ сайта уникален во всём сервисе', async () => {
    const [b] = await database.db.select().from(sites).where(eq(sites.id, siteOfB));
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.insert(sites).values({ accountId: accountA, domain: 'k.ru', siteKey: b?.siteKey ?? '' }),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23505', constraint: 'sites_site_key_unique' });
  });

  it('ключ сайта только 24 символа A-Z a-z 0-9', async () => {
    const error = await rejectionOf(
      withAccount(accountA, (tx) =>
        tx.insert(sites).values({ accountId: accountA, domain: 'short.ru', siteKey: 'abc' }),
      ),
    );
    expect(codeOf(error)).toEqual({ code: '23514', constraint: 'sites_site_key_check' });
  });

  it('удаление сайта удаляет его настройки', async () => {
    const siteId = randomUUID();
    await withAccount(accountA, async (tx) => {
      await tx
        .insert(sites)
        .values({ id: siteId, accountId: accountA, domain: 'del.ru', siteKey: generateSiteKey() });
      await tx
        .insert(widgetSettings)
        .values({ siteId, accountId: accountA, settings: defaultWidgetSettings });
    });
    await withAccount(accountA, (tx) => tx.delete(sites).where(eq(sites.id, siteId)));
    const left = await database.db
      .select()
      .from(widgetSettings)
      .where(eq(widgetSettings.siteId, siteId));
    expect(left).toEqual([]);
  });

  it('настройки: одна строка на сайт', async () => {
    const error = await rejectionOf(
      database.db
        .insert(widgetSettings)
        .values({ siteId: siteOfB, accountId: accountB, settings: defaultWidgetSettings }),
    );
    expect(error).not.toBeNull();
  });
});
