import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { defaultWidgetSettings, generateSiteKey, siteSchema } from '@saas/shared';
import { buildApp } from '../src/app.ts';
import {
  memberships,
  sites,
  userAccounts,
  users,
  widgetSettings,
  withoutAccount,
} from '../src/db/index.ts';
import { createAccountWithOwner } from '../src/modules/accounts/accounts.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { insertSession } from '../src/modules/auth/sessions.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-021: маршруты сайтов и настроек виджета. Только через withMember, account_id из сессии.

const ORIGIN = 'https://cabinet.example.test';

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let counter = 0;

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newApp(): FastifyInstance {
  const app = buildApp({
    cabinet: { url: ORIGIN, origins: [ORIGIN], serviceName: 'Тест', mailer: new MemoryMailer() },
  });
  opened.push(app);
  return app;
}

type Person = { cookie: string; userId: string; accountId: string };

// Пользователь с подтверждённой почтой, своим аккаунтом (владелец) и сессией.
// Без регистрации через API: argon2 здесь не нужен, маршруты входа проверяет auth-routes.test.ts.
async function newOwner(): Promise<Person> {
  counter += 1;
  const [user] = await database.db
    .insert(users)
    .values({
      email: `sites${counter}@example.test`,
      passwordHash: 'HASH',
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  const userId = user?.id ?? '';
  const accountId = await createAccountWithOwner({ ownerUserId: userId, name: 'Аккаунт' });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, accountId));
  return { cookie: `__Host-session=${sessionId}`, userId, accountId };
}

// Сотрудник (member) в аккаунте владельца, текущий аккаунт сессии: этот аккаунт.
async function newMemberOf(owner: Person): Promise<Person> {
  counter += 1;
  const [user] = await database.db
    .insert(users)
    .values({
      email: `member${counter}@example.test`,
      passwordHash: 'H',
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  const userId = user?.id ?? '';
  await database.db
    .insert(memberships)
    .values({ accountId: owner.accountId, userId, role: 'member' });
  await database.db.insert(userAccounts).values({ userId, accountId: owner.accountId });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, owner.accountId));
  return { cookie: `__Host-session=${sessionId}`, userId, accountId: owner.accountId };
}

type Options = { cookie?: string; origin?: string | null; payload?: unknown };

function call(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  options: Options = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) {
    headers['cookie'] = options.cookie;
  }
  if (method !== 'GET' && options.origin !== null) {
    headers['origin'] = options.origin ?? ORIGIN;
  }
  return app.inject({
    method,
    url,
    headers,
    ...(options.payload === undefined ? {} : { payload: options.payload as object }),
  });
}

async function createSite(app: FastifyInstance, person: Person, domain: string) {
  const response = await call(app, 'POST', '/api/sites', {
    cookie: person.cookie,
    payload: { domain },
  });
  expect(response.statusCode).toBe(201);
  return siteSchema.parse(response.json<{ site: unknown }>().site);
}

describe('сайты: добавление, список, изменение, удаление', () => {
  it('добавление: сайт с ключом и настройки по умолчанию, account_id из сессии', async () => {
    const app = newApp();
    const owner = await newOwner();

    const response = await call(app, 'POST', '/api/sites', {
      cookie: owner.cookie,
      payload: { domain: 'Пример.РФ', metrikaCounterId: '12345678', accountId: randomUUID() },
    });

    expect(response.statusCode).toBe(201);
    const site = siteSchema.parse(response.json<{ site: unknown }>().site);
    expect(site.domain).toBe('xn--e1afmkfd.xn--p1ai');
    expect(site.metrikaCounterId).toBe('12345678');
    expect(site.siteKey).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(site.installation).toEqual({ status: 'not_found', lastSeenAt: null });
    const [row] = await database.db.select().from(sites).where(eq(sites.id, site.id));
    expect(row?.accountId).toBe(owner.accountId);
    const [settings] = await database.db
      .select()
      .from(widgetSettings)
      .where(eq(widgetSettings.siteId, site.id));
    expect(settings?.accountId).toBe(owner.accountId);
    expect(settings?.settings).toEqual(defaultWidgetSettings);
  });

  it('список: только сайты своего аккаунта', async () => {
    const app = newApp();
    const a = await newOwner();
    const b = await newOwner();
    await createSite(app, a, 'a-site.ru');
    await createSite(app, b, 'b-site.ru');

    const response = await call(app, 'GET', '/api/sites', { cookie: a.cookie });

    expect(response.statusCode).toBe(200);
    const list = response.json<{ sites: { domain: string }[] }>().sites;
    expect(list.map((site) => site.domain)).toEqual(['a-site.ru']);
  });

  it('страница сайта: сайт и адрес скрипта виджета из настройки сервера', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'page.ru');

    const response = await call(app, 'GET', `/api/sites/${site.id}`, { cookie: owner.cookie });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ site, widgetScriptUrl: `${ORIGIN}/api/widget.js` });
  });

  it('неверный домен и адрес с путём: 400 с именем поля', async () => {
    const app = newApp();
    const owner = await newOwner();
    for (const domain of ['https://site.ru/page', 'site.ru:80', '*.site.ru']) {
      const response = await call(app, 'POST', '/api/sites', {
        cookie: owner.cookie,
        payload: { domain },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'validation_error', fields: ['domain'] });
    }
  });

  it('домен уже есть в аккаунте: 409 domain_taken; в другом аккаунте можно', async () => {
    const app = newApp();
    const a = await newOwner();
    const b = await newOwner();
    await createSite(app, a, 'same.ru');

    const again = await call(app, 'POST', '/api/sites', {
      cookie: a.cookie,
      payload: { domain: 'SAME.ru' },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'domain_taken' });
    await createSite(app, b, 'same.ru');
  });

  it('изменение домена и счётчика; счётчик можно убрать', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'old.ru');

    const response = await call(app, 'PUT', `/api/sites/${site.id}`, {
      cookie: owner.cookie,
      payload: { domain: 'new.ru', metrikaCounterId: '' },
    });

    expect(response.statusCode).toBe(200);
    const updated = siteSchema.parse(response.json<{ site: unknown }>().site);
    expect(updated).toMatchObject({ id: site.id, domain: 'new.ru', metrikaCounterId: null });
    expect(updated.siteKey).toBe(site.siteKey);
  });

  it('изменение на домен другого своего сайта: 409 domain_taken', async () => {
    const app = newApp();
    const owner = await newOwner();
    await createSite(app, owner, 'one.ru');
    const two = await createSite(app, owner, 'two.ru');

    const response = await call(app, 'PUT', `/api/sites/${two.id}`, {
      cookie: owner.cookie,
      payload: { domain: 'one.ru', metrikaCounterId: null },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'domain_taken' });
  });

  it('удаление: 204, сайта и настроек больше нет', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'gone.ru');

    const response = await call(app, 'DELETE', `/api/sites/${site.id}`, { cookie: owner.cookie });

    expect(response.statusCode).toBe(204);
    expect(
      (await call(app, 'GET', `/api/sites/${site.id}`, { cookie: owner.cookie })).statusCode,
    ).toBe(404);
    const left = await database.db
      .select()
      .from(widgetSettings)
      .where(eq(widgetSettings.siteId, site.id));
    expect(left).toEqual([]);
  });

  it('номер сайта не UUID: 404', async () => {
    const app = newApp();
    const owner = await newOwner();
    const response = await call(app, 'GET', '/api/sites/not-a-uuid', { cookie: owner.cookie });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });
});

describe('статус установки', () => {
  async function siteWithLastSeen(lastSeenAt: Date | null) {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'status.ru');
    await database.db.update(sites).set({ lastSeenAt }).where(eq(sites.id, site.id));
    const response = await call(app, 'GET', `/api/sites/${site.id}`, { cookie: owner.cookie });
    return siteSchema.parse(response.json<{ site: unknown }>().site).installation;
  }

  it('сигнал час назад: установлен, время сигнала в ответе', async () => {
    const seen = new Date(Date.now() - 3_600_000);
    expect(await siteWithLastSeen(seen)).toEqual({
      status: 'installed',
      lastSeenAt: seen.toISOString(),
    });
  });

  it('последний сигнал 8 дней назад: не найден, время сигнала в ответе', async () => {
    const seen = new Date(Date.now() - 8 * 24 * 3_600_000);
    expect(await siteWithLastSeen(seen)).toEqual({
      status: 'not_found',
      lastSeenAt: seen.toISOString(),
    });
  });

  it('сигналов не было: не найден', async () => {
    expect(await siteWithLastSeen(null)).toEqual({ status: 'not_found', lastSeenAt: null });
  });
});

describe('пределы', () => {
  it('не больше 50 сайтов на аккаунт: 409 site_limit_reached', async () => {
    const app = newApp();
    const owner = await newOwner();
    await database.db.insert(sites).values(
      Array.from({ length: 49 }, (_, index) => ({
        accountId: owner.accountId,
        domain: `s${index}.ru`,
        siteKey: generateSiteKey(),
      })),
    );
    await createSite(app, owner, 'fiftieth.ru');

    const response = await call(app, 'POST', '/api/sites', {
      cookie: owner.cookie,
      payload: { domain: 'extra.ru' },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'site_limit_reached' });
  });

  it('частота создания: 20 в час на аккаунт, дальше 429; другой аккаунт не задет', async () => {
    const app = newApp();
    const owner = await newOwner();
    for (let index = 0; index < 20; index += 1) {
      await createSite(app, owner, `rate${index}.ru`);
    }
    const response = await call(app, 'POST', '/api/sites', {
      cookie: owner.cookie,
      payload: { domain: 'rate-extra.ru' },
    });
    expect(response.statusCode).toBe(429);
    expect(response.json()).toEqual({ error: 'too_many_requests' });

    await createSite(app, await newOwner(), 'other.ru');
  });
});

describe('настройки виджета', () => {
  it('чтение: настройки по умолчанию; сохранение: новые настройки читаются', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'widget.ru');
    const url = `/api/sites/${site.id}/widget-settings`;

    const read = await call(app, 'GET', url, { cookie: owner.cookie });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ settings: defaultWidgetSettings });

    const changed = structuredClone(defaultWidgetSettings);
    changed.button.color = '#FF0000';
    changed.chooser.title = '<b>Привет</b>';
    changed.timerPopup.enabled = true;
    const saved = await call(app, 'PUT', url, {
      cookie: owner.cookie,
      payload: { settings: changed },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ settings: changed });
    expect((await call(app, 'GET', url, { cookie: owner.cookie })).json()).toEqual({
      settings: changed,
    });
  });

  it('неверные настройки: 400 с именами полей, в базе прежние', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'bad-widget.ru');
    const bad = structuredClone(defaultWidgetSettings);
    bad.button.color = 'red';

    const response = await call(app, 'PUT', `/api/sites/${site.id}/widget-settings`, {
      cookie: owner.cookie,
      payload: { settings: bad },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: 'validation_error',
      fields: ['settings.button.color'],
    });
    const [row] = await database.db
      .select()
      .from(widgetSettings)
      .where(eq(widgetSettings.siteId, site.id));
    expect(row?.settings).toEqual(defaultWidgetSettings);
  });

  it('тело больше 16 КБ: отклоняется', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'big.ru');
    const response = await call(app, 'PUT', `/api/sites/${site.id}/widget-settings`, {
      cookie: owner.cookie,
      payload: { settings: defaultWidgetSettings, junk: 'x'.repeat(20_000) },
    });
    expect(response.statusCode).toBe(413);
  });
});

describe('роли: сайты меняет только владелец, настройки виджета и сотрудник', () => {
  it('member: список и настройки да, добавить, изменить, удалить сайт нельзя (403)', async () => {
    const app = newApp();
    const owner = await newOwner();
    const member = await newMemberOf(owner);
    const site = await createSite(app, owner, 'team.ru');

    expect((await call(app, 'GET', '/api/sites', { cookie: member.cookie })).statusCode).toBe(200);
    const settingsUrl = `/api/sites/${site.id}/widget-settings`;
    expect(
      (
        await call(app, 'PUT', settingsUrl, {
          cookie: member.cookie,
          payload: { settings: defaultWidgetSettings },
        })
      ).statusCode,
    ).toBe(200);
    const denied = [
      await call(app, 'POST', '/api/sites', { cookie: member.cookie, payload: { domain: 'm.ru' } }),
      await call(app, 'PUT', `/api/sites/${site.id}`, {
        cookie: member.cookie,
        payload: { domain: 'm.ru', metrikaCounterId: null },
      }),
      await call(app, 'DELETE', `/api/sites/${site.id}`, { cookie: member.cookie }),
    ];
    expect(denied.map((response) => response.statusCode)).toEqual([403, 403, 403]);
  });
});

// Все маршруты: «без сессии 401», «другой аккаунт 404», «изменяющий запрос без Origin 403».
type Route = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: (siteId: string) => string;
  payload?: unknown;
};

const siteRoutes: Route[] = [
  { method: 'GET', path: (id) => `/api/sites/${id}` },
  {
    method: 'PUT',
    path: (id) => `/api/sites/${id}`,
    payload: { domain: 'x.ru', metrikaCounterId: null },
  },
  { method: 'DELETE', path: (id) => `/api/sites/${id}` },
  { method: 'GET', path: (id) => `/api/sites/${id}/widget-settings` },
  {
    method: 'PUT',
    path: (id) => `/api/sites/${id}/widget-settings`,
    payload: { settings: defaultWidgetSettings },
  },
];

const allRoutes: Route[] = [
  { method: 'GET', path: () => '/api/sites' },
  { method: 'POST', path: () => '/api/sites', payload: { domain: 'x.ru' } },
  ...siteRoutes,
];

describe('защита всех маршрутов', () => {
  it.each(allRoutes)('$method $path: без сессии 401', async (route) => {
    const app = newApp();
    const response = await call(app, route.method, route.path(randomUUID()), {
      payload: route.payload,
    });
    expect(response.statusCode).toBe(401);
  });

  it.each(siteRoutes)('$method $path: сайт другого аккаунта 404, сайт не тронут', async (route) => {
    const app = newApp();
    const owner = await newOwner();
    const stranger = await newOwner();
    const site = await createSite(app, owner, 'private.ru');

    const response = await call(app, route.method, route.path(site.id), {
      cookie: stranger.cookie,
      payload: route.payload,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
    const [row] = await database.db.select().from(sites).where(eq(sites.id, site.id));
    expect(row?.domain).toBe('private.ru');
    const [settings] = await database.db
      .select()
      .from(widgetSettings)
      .where(eq(widgetSettings.siteId, site.id));
    expect(settings?.settings).toEqual(defaultWidgetSettings);
  });

  it.each(allRoutes.filter((route) => route.method !== 'GET'))(
    '$method $path: без Origin и с чужим Origin 403, ничего не изменено',
    async (route) => {
      const app = newApp();
      const owner = await newOwner();
      const site = await createSite(app, owner, 'origin.ru');
      for (const origin of [null, 'https://evil.example']) {
        const response = await call(app, route.method, route.path(site.id), {
          cookie: owner.cookie,
          origin,
          payload: route.payload,
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toEqual({ error: 'forbidden_origin' });
      }
      const rows = await database.db
        .select()
        .from(sites)
        .where(eq(sites.accountId, owner.accountId));
      expect(rows.map((row) => row.domain)).toEqual(['origin.ru']);
    },
  );
});
