import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import {
  createVisitResponseSchema,
  defaultWidgetSettings,
  siteSchema,
  widgetPublicSettingsResponseSchema,
  type Site,
} from '@saas/shared';
import { buildApp } from '../src/app.ts';
import type { ApiSettings } from '../src/api.ts';
import {
  accounts,
  sites,
  users,
  visits,
  widgetStatsDaily,
  withoutAccount,
} from '../src/db/index.ts';
import { createAccountWithOwner } from '../src/modules/accounts/accounts.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { insertSession } from '../src/modules/auth/sessions.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-022: публичные адреса скрипта виджета /api/widget/:siteKey/...
// Без cookie и сессии: сайт находится только по ключу, запрос принимается только с домена сайта.

const CABINET = 'https://cabinet.example.test';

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

function newApp(widgetLimits?: ApiSettings['widgetLimits']): FastifyInstance {
  const app = buildApp({
    cabinet: {
      url: CABINET,
      origins: [CABINET],
      serviceName: 'Тест',
      mailer: new MemoryMailer(),
      ...(widgetLimits === undefined ? {} : { widgetLimits }),
    },
  });
  opened.push(app);
  return app;
}

type Owner = { cookie: string; accountId: string };

async function newOwner(): Promise<Owner> {
  counter += 1;
  const [user] = await database.db
    .insert(users)
    .values({
      email: `widget${counter}@example.test`,
      passwordHash: 'H',
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  const userId = user?.id ?? '';
  const accountId = await createAccountWithOwner({ ownerUserId: userId, name: 'Аккаунт' });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, accountId));
  return { cookie: `__Host-session=${sessionId}`, accountId };
}

// Сайт создаётся через адрес кабинета: так в базе есть и указатель ключа (site_keys).
async function newSite(
  app: FastifyInstance,
  domain: string,
  metrikaCounterId = '',
): Promise<{ site: Site; owner: Owner }> {
  const owner = await newOwner();
  const response = await app.inject({
    method: 'POST',
    url: '/api/sites',
    headers: { cookie: owner.cookie, origin: CABINET },
    payload: { domain, metrikaCounterId },
  });
  expect(response.statusCode).toBe(201);
  return { site: siteSchema.parse(response.json<{ site: unknown }>().site), owner };
}

type Route = 'settings' | 'load' | 'events' | 'visits';

const validVisit = {
  platform: 'telegram',
  clientId: '1712345678901234567',
  utmSource: 'yandex',
  utmMedium: 'cpc',
  utmCampaign: 'winter',
  utmContent: null,
  utmTerm: '',
  yclid: '987654321',
  referrer: 'https://ya.ru/',
  landingUrl: 'https://site.ru/?utm_source=yandex',
  pageUrl: 'https://site.ru/catalog',
};

const bodyOf: Record<Route, unknown> = {
  settings: undefined,
  load: undefined,
  events: { type: 'open' },
  visits: validVisit,
};

type CallOptions = {
  origin?: string | null;
  body?: unknown;
  ip?: string;
  contentType?: string;
};

// Запрос как от скрипта: тело JSON в text/plain (простой запрос без предзапроса CORS).
function call(
  app: FastifyInstance,
  route: Route,
  siteKey: string,
  options: CallOptions = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (options.origin !== null && options.origin !== undefined) {
    headers['origin'] = options.origin;
  }
  const body = 'body' in options ? options.body : bodyOf[route];
  if (body !== undefined) {
    headers['content-type'] = options.contentType ?? 'text/plain;charset=UTF-8';
  }
  return app.inject({
    method: route === 'settings' ? 'GET' : 'POST',
    url: `/api/widget/${siteKey}/${route}`,
    headers,
    remoteAddress: options.ip ?? '127.0.0.1',
    ...(body === undefined
      ? {}
      : { payload: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

const okStatus: Record<Route, number> = { settings: 200, load: 204, events: 204, visits: 201 };
const routes: Route[] = ['settings', 'load', 'events', 'visits'];

async function statsOf(siteId: string) {
  const rows = await database.db
    .select()
    .from(widgetStatsDaily)
    .where(eq(widgetStatsDaily.siteId, siteId));
  return rows;
}

describe.each(routes)('адрес %s: проверка Origin', (route) => {
  it.each([
    ['точный домен', 'https://site.ru'],
    ['поддомен', 'https://shop.site.ru'],
    ['поддомен поддомена', 'https://a.b.site.ru'],
  ])('%s (%s): принимается, CORS ровно для этого Origin', async (_name, origin) => {
    const app = newApp();
    const { site } = await newSite(app, 'site.ru');

    const response = await call(app, route, site.siteKey, { origin });

    expect(response.statusCode).toBe(okStatus[route]);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    expect(String(response.headers['vary'])).toMatch(/origin/i);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it.each([
    ['чужой домен', 'https://other.ru'],
    ['домен-приставка', 'https://evilsite.ru'],
    ['домен сайта как поддомен чужого', 'https://site.ru.evil.com'],
    ['null', 'null'],
    ['без Origin', null],
    ['другая схема http', 'http://site.ru'],
    ['другой порт', 'https://site.ru:8443'],
    ['с путём', 'https://site.ru/page'],
  ])('%s (%s): 403 forbidden_origin без CORS', async (_name, origin) => {
    const app = newApp();
    const { site } = await newSite(app, 'site.ru');

    const response = await call(app, route, site.siteKey, { origin });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'forbidden_origin' });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('чужой Origin ничего не пишет: ни счётчиков, ни визитов, ни времени сигнала', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'quiet.ru');

    await call(app, route, site.siteKey, { origin: 'https://evil.ru' });

    expect(await statsOf(site.id)).toEqual([]);
    expect(await database.db.select().from(visits).where(eq(visits.siteId, site.id))).toEqual([]);
    const [row] = await database.db.select().from(sites).where(eq(sites.id, site.id));
    expect(row?.lastSeenAt).toBeNull();
  });
});

describe.each(routes)('адрес %s: ключ сайта', (route) => {
  it.each([
    ['неизвестный ключ', 'Z'.repeat(24)],
    ['короткий', 'abc'],
    ['длинный', 'A'.repeat(25)],
    ['с недопустимыми символами', `${'A'.repeat(23)}-`],
  ])('%s: 404 not_found без CORS', async (_name, siteKey) => {
    const app = newApp();

    const response = await call(app, route, siteKey, { origin: 'https://site.ru' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('ключ удалённого сайта: 404', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'gone.ru');
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/sites/${site.id}`,
      headers: { cookie: owner.cookie, origin: CABINET },
    });
    expect(deleted.statusCode).toBe(204);

    const response = await call(app, route, site.siteKey, { origin: 'https://gone.ru' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });
});

describe('поиск сайта по ключу', () => {
  // Запросы приложения без служебных: роли (только в тестах), настройки аккаунта
  // и проверочного select 1.
  const service = (text: string) =>
    text === 'set local role saas_app' || text.includes('set_config') || text === 'select 1';

  function workQueries(from: number): string[] {
    return database.queries
      .slice(from)
      .map((query) => query.sql)
      .filter((text) => !service(text));
  }

  it('неизвестный ключ: один запрос к базе (указатель ключа)', async () => {
    const app = newApp();
    const before = database.queries.length;

    await call(app, 'settings', 'Q'.repeat(24), { origin: 'https://site.ru' });

    const queries = workQueries(before);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('"site_keys"');
  });

  it('работа с сайтом идёт под аккаунтом сайта (withAccount), без сессии', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'acc.ru');
    const before = database.queries.length;

    const response = await call(app, 'load', site.siteKey, { origin: 'https://acc.ru' });

    expect(response.statusCode).toBe(204);
    const accountsSet = database.queries
      .slice(before)
      .filter((query) => query.sql.includes(`set_config('app.account_id'`))
      .map((query) => query.params[0] ?? '');
    // Первая транзакция: указатель ключа без аккаунта, вторая: аккаунт сайта.
    expect(accountsSet).toEqual(['', owner.accountId]);
    expect(database.queries.slice(before).some((query) => query.sql.includes('sessions'))).toBe(
      false,
    );
  });
});

describe('настройки', () => {
  it('отдаёт настройки, счётчик Метрики и список мессенджеров; внутренних полей нет', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'conf.ru', '12345678');

    const response = await call(app, 'settings', site.siteKey, { origin: 'https://conf.ru' });

    expect(response.statusCode).toBe(200);
    const body = response.json<Record<string, unknown>>();
    expect(widgetPublicSettingsResponseSchema.parse(body)).toEqual(body);
    expect(body).toEqual({
      settings: defaultWidgetSettings,
      metrikaCounterId: '12345678',
      messengers: [],
    });
    const text = response.body;
    expect(text).not.toContain(site.id);
    expect(text).not.toContain(site.siteKey);
  });

  it('изменённые в кабинете настройки видны скрипту сразу', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'live.ru');
    const changed = {
      ...defaultWidgetSettings,
      button: { ...defaultWidgetSettings.button, color: '#123456' },
    };
    const saved = await app.inject({
      method: 'PUT',
      url: `/api/sites/${site.id}/widget-settings`,
      headers: { cookie: owner.cookie, origin: CABINET },
      payload: { settings: changed },
    });
    expect(saved.statusCode).toBe(200);

    const response = await call(app, 'settings', site.siteKey, { origin: 'https://live.ru' });

    expect(response.json<{ settings: unknown }>().settings).toEqual(changed);
  });
});

describe('сигнал загрузки', () => {
  it('пишет last_seen_at и прибавляет loads; кабинет видит «установлен»', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'seen.ru');

    expect((await call(app, 'load', site.siteKey, { origin: 'https://seen.ru' })).statusCode).toBe(
      204,
    );
    expect((await call(app, 'load', site.siteKey, { origin: 'https://seen.ru' })).statusCode).toBe(
      204,
    );

    const [row] = await database.db.select().from(sites).where(eq(sites.id, site.id));
    expect(row?.lastSeenAt).toBeInstanceOf(Date);
    const [stats] = await statsOf(site.id);
    expect(stats).toMatchObject({ loads: 2, opens: 0, timerShows: 0, exitShows: 0 });
    const page = await app.inject({
      method: 'GET',
      url: `/api/sites/${site.id}`,
      headers: { cookie: owner.cookie },
    });
    expect(page.json<{ site: Site }>().site.installation.status).toBe('installed');
  });

  it('last_seen_at не переписывается чаще раза в 5 минут', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'rare.ru');
    const recent = new Date(Date.now() - 60_000);
    const old = new Date(Date.now() - 6 * 60_000);

    await database.db.update(sites).set({ lastSeenAt: recent }).where(eq(sites.id, site.id));
    await call(app, 'load', site.siteKey, { origin: 'https://rare.ru' });
    const [kept] = await database.db.select().from(sites).where(eq(sites.id, site.id));
    expect(kept?.lastSeenAt?.getTime()).toBe(recent.getTime());

    await database.db.update(sites).set({ lastSeenAt: old }).where(eq(sites.id, site.id));
    await call(app, 'load', site.siteKey, { origin: 'https://rare.ru' });
    const [updated] = await database.db.select().from(sites).where(eq(sites.id, site.id));
    expect(updated?.lastSeenAt?.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it('тело сигнала не нужно и не читается', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'body.ru');

    const response = await call(app, 'load', site.siteKey, {
      origin: 'https://body.ru',
      body: { anything: 'x' },
    });

    expect(response.statusCode).toBe(204);
  });
});

describe('события', () => {
  it.each([
    ['open', 'opens'],
    ['timer_show', 'timerShows'],
    ['exit_show', 'exitShows'],
  ] as const)('%s прибавляет %s', async (type, field) => {
    const app = newApp();
    const { site } = await newSite(app, `ev-${type.replace('_', '-')}.ru`);
    const origin = `https://ev-${type.replace('_', '-')}.ru`;

    await call(app, 'events', site.siteKey, { origin, body: { type } });
    await call(app, 'events', site.siteKey, { origin, body: { type } });

    const [stats] = await statsOf(site.id);
    expect(stats?.[field]).toBe(2);
    expect(stats?.loads).toBe(0);
  });

  it.each([
    ['неизвестный вид', { type: 'click' }],
    ['без вида', {}],
    ['не JSON', 'type=open'],
    ['пустое тело', ''],
  ])('%s: 400, счётчики не тронуты', async (_name, body) => {
    const app = newApp();
    const { site } = await newSite(app, 'bad-event.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://bad-event.ru',
      body,
    });

    expect(response.statusCode).toBe(400);
    expect(await statsOf(site.id)).toEqual([]);
  });

  it('тело application/json тоже принимается', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'json.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://json.ru',
      body: { type: 'open' },
      contentType: 'application/json',
    });

    expect(response.statusCode).toBe(204);
  });

  it('тело больше предела: 413', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'big.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://big.ru',
      body: { type: 'open', padding: 'x'.repeat(5000) },
    });

    expect(response.statusCode).toBe(413);
  });

  it('одновременные события дают точную сумму', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'race.ru');
    const origin = 'https://race.ru';

    const responses = await Promise.all([
      ...Array.from({ length: 30 }, () =>
        call(app, 'events', site.siteKey, { origin, body: { type: 'open' } }),
      ),
      ...Array.from({ length: 20 }, () => call(app, 'load', site.siteKey, { origin })),
      ...Array.from({ length: 10 }, () =>
        call(app, 'events', site.siteKey, { origin, body: { type: 'exit_show' } }),
      ),
    ]);

    expect(responses.every((response) => response.statusCode === 204)).toBe(true);
    const rows = await statsOf(site.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ opens: 30, loads: 20, exitShows: 10, timerShows: 0 });
  });

  it('дата счётчика: сегодня по часовому поясу аккаунта', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'tz.ru');
    const timezone = 'Pacific/Kiritimati';
    await database.db.update(accounts).set({ timezone }).where(eq(accounts.id, owner.accountId));

    await call(app, 'events', site.siteKey, { origin: 'https://tz.ru', body: { type: 'open' } });

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
    const [stats] = await statsOf(site.id);
    expect(stats?.date).toBe(today);
  });
});

describe('визит', () => {
  it('создаёт визит под аккаунтом сайта и возвращает код из 16 символов', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'visit.ru');

    const response = await call(app, 'visits', site.siteKey, { origin: 'https://visit.ru' });

    expect(response.statusCode).toBe(201);
    const { code } = createVisitResponseSchema.parse(response.json());
    expect(code).toMatch(/^[A-Za-z0-9]{16}$/);
    const [row] = await database.db.select().from(visits).where(eq(visits.code, code));
    expect(row).toMatchObject({
      accountId: owner.accountId,
      siteId: site.id,
      platform: 'telegram',
      clientIdYm: '1712345678901234567',
      utmSource: 'yandex',
      utmMedium: 'cpc',
      utmCampaign: 'winter',
      utmContent: null,
      utmTerm: null,
      yclid: '987654321',
      referrer: 'https://ya.ru/',
      landingUrl: 'https://site.ru/?utm_source=yandex',
      pageUrl: 'https://site.ru/catalog',
    });
    const lifetime = (row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0);
    expect(lifetime).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('каждый визит со своим кодом', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'many.ru');

    const codes = new Set<string>();
    for (let i = 0; i < 10; i += 1) {
      const response = await call(app, 'visits', site.siteKey, { origin: 'https://many.ru' });
      codes.add(createVisitResponseSchema.parse(response.json()).code);
    }

    expect(codes.size).toBe(10);
  });

  it.each([
    ['мессенджер не из списка', { platform: 'whatsapp' }],
    ['javascript: в адресе страницы', { pageUrl: 'javascript:alert(1)' }],
    ['javascript: в первой странице', { landingUrl: 'javascript:alert(1)' }],
    ['javascript: в referrer', { referrer: 'javascript:alert(1)' }],
    ['длинная метка', { utmSource: 'u'.repeat(300) }],
    ['длинный адрес', { pageUrl: `https://visit.ru/${'p'.repeat(2100)}` }],
    ['ClientID не цифры', { clientId: 'abc' }],
    ['число вместо строки', { utmTerm: 5 }],
  ])('%s: 400, визита нет', async (_name, change) => {
    const app = newApp();
    const { site } = await newSite(app, 'badvisit.ru');

    const response = await call(app, 'visits', site.siteKey, {
      origin: 'https://badvisit.ru',
      body: { ...validVisit, ...change },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string }>().error).toBe('validation_error');
    expect(await database.db.select().from(visits).where(eq(visits.siteId, site.id))).toEqual([]);
  });

  it('account_id и site_id из тела не используются', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'spoof.ru');
    const other = await newSite(app, 'other-spoof.ru');

    const response = await call(app, 'visits', site.siteKey, {
      origin: 'https://spoof.ru',
      body: { ...validVisit, accountId: other.owner.accountId, siteId: other.site.id },
    });

    const { code } = createVisitResponseSchema.parse(response.json());
    const [row] = await database.db
      .select({ accountId: visits.accountId, siteId: visits.siteId })
      .from(visits)
      .where(and(eq(visits.code, code), eq(visits.accountId, owner.accountId)));
    expect(row).toEqual({ accountId: owner.accountId, siteId: site.id });
  });
});

describe('CORS только у адресов виджета', () => {
  it('адреса кабинета без Access-Control-Allow-Origin', async () => {
    const app = newApp();
    const { owner } = await newSite(app, 'cab.ru');

    const response = await app.inject({
      method: 'GET',
      url: '/api/sites',
      headers: { cookie: owner.cookie, origin: 'https://cab.ru' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('предзапроса нет: OPTIONS не обрабатывается, CORS не выдаётся', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'pre.ru');

    const response = await app.inject({
      method: 'OPTIONS',
      url: `/api/widget/${site.siteKey}/visits`,
      headers: {
        origin: 'https://pre.ru',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('изменяющий адрес виджета не требует Origin кабинета', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'nocab.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://nocab.ru',
      body: { type: 'open' },
    });

    expect(response.statusCode).toBe(204);
  });
});

describe('предел частоты', () => {
  const minute = 60_000;

  it('по IP: сверх предела 429, другой IP проходит', async () => {
    const app = newApp({ byIp: { limit: 3, windowMs: minute } });
    const { site } = await newSite(app, 'ip.ru');
    const origin = 'https://ip.ru';

    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      codes.push((await call(app, 'load', site.siteKey, { origin, ip: '10.0.0.1' })).statusCode);
    }
    const otherIp = await call(app, 'load', site.siteKey, { origin, ip: '10.0.0.2' });

    expect(codes).toEqual([204, 204, 204, 429]);
    expect(otherIp.statusCode).toBe(204);
  });

  it('по IP: адреса IPv6 одной подсети /64 считаются вместе (Л-6 TASK-019)', async () => {
    const app = newApp({ byIp: { limit: 2, windowMs: minute } });
    const { site } = await newSite(app, 'ipv6.ru');
    const origin = 'https://ipv6.ru';

    const first = await call(app, 'load', site.siteKey, { origin, ip: '2001:db8:1:2::1' });
    const second = await call(app, 'load', site.siteKey, { origin, ip: '2001:db8:1:2::ffff' });
    const third = await call(app, 'load', site.siteKey, { origin, ip: '2001:db8:1:2:aaaa::1' });
    const otherNet = await call(app, 'load', site.siteKey, { origin, ip: '2001:db8:1:3::1' });

    expect([first, second, third, otherNet].map((response) => response.statusCode)).toEqual([
      204, 204, 429, 204,
    ]);
  });

  it('по IP: считаются и запросы с неверным ключом', async () => {
    const app = newApp({ byIp: { limit: 2, windowMs: minute } });

    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await call(app, 'settings', 'bad', { origin: 'https://x.ru' })).statusCode);
    }

    expect(codes).toEqual([404, 404, 429]);
  });

  // TASK-027 (Л-1 security TASK-022): чтение настроек предел сайта не расходует и им
  // не ограничено. Иначе посторонний с многих IP выбрал бы предел, и кнопка виджета
  // не показалась бы настоящим посетителям. Предел по IP на настройки действует.
  it('по ключу сайта: настройки не расходуют предел сайта и не упираются в него', async () => {
    const app = newApp({ bySiteKey: { limit: 1, windowMs: minute } });
    const { site } = await newSite(app, 'keyset.ru');
    const origin = 'https://keyset.ru';

    const settings: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const response = await call(app, 'settings', site.siteKey, { origin, ip: `10.9.0.${i + 1}` });
      settings.push(response.statusCode);
    }
    const load = await call(app, 'load', site.siteKey, { origin, ip: '10.9.1.1' });
    const loadAgain = await call(app, 'load', site.siteKey, { origin, ip: '10.9.1.2' });
    const settingsAfter = await call(app, 'settings', site.siteKey, { origin, ip: '10.9.1.3' });

    expect(settings).toEqual([200, 200, 200, 200, 200]);
    expect([load.statusCode, loadAgain.statusCode]).toEqual([204, 429]);
    expect(settingsAfter.statusCode).toBe(200);
  });

  it('по IP: настройки ограничены пределом по IP', async () => {
    const app = newApp({ byIp: { limit: 2, windowMs: minute } });
    const { site } = await newSite(app, 'ipset.ru');
    const origin = 'https://ipset.ru';

    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await call(app, 'settings', site.siteKey, { origin })).statusCode);
    }

    expect(codes).toEqual([200, 200, 429]);
  });

  it('по ключу сайта: сверх предела 429 с любых IP, другой сайт проходит', async () => {
    const app = newApp({ bySiteKey: { limit: 3, windowMs: minute } });
    const { site } = await newSite(app, 'key.ru');
    const other = await newSite(app, 'key2.ru');

    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await call(app, 'load', site.siteKey, {
        origin: 'https://key.ru',
        ip: `10.1.0.${i + 1}`,
      });
      codes.push(response.statusCode);
    }
    const otherSite = await call(app, 'load', other.site.siteKey, { origin: 'https://key2.ru' });

    expect(codes).toEqual([204, 204, 204, 429]);
    expect(otherSite.statusCode).toBe(204);
    expect((await statsOf(site.id))[0]?.loads).toBe(3);
  });

  it('визиты: свой предел по IP, ниже общего', async () => {
    const app = newApp({ visitsByIp: { limit: 2, windowMs: minute } });
    const { site } = await newSite(app, 'vlimit.ru');
    const origin = 'https://vlimit.ru';

    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await call(app, 'visits', site.siteKey, { origin })).statusCode);
    }
    const load = await call(app, 'load', site.siteKey, { origin });

    expect(codes).toEqual([201, 201, 429]);
    expect(load.statusCode).toBe(204);
    const rows = await database.db
      .select({ n: sql<number>`count(*)::int` })
      .from(visits)
      .where(eq(visits.siteId, site.id));
    expect(rows[0]?.n).toBe(2);
  });

  it('ответ 429: too_many_requests', async () => {
    const app = newApp({ byIp: { limit: 1, windowMs: minute } });

    await call(app, 'settings', 'Z'.repeat(24), { origin: 'https://x.ru' });
    const response = await call(app, 'settings', 'Z'.repeat(24), { origin: 'https://x.ru' });

    expect(response.statusCode).toBe(429);
    expect(response.json()).toEqual({ error: 'too_many_requests' });
  });
});
