import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { createVisitResponseSchema, siteSchema, widgetApiLimits, type Site } from '@saas/shared';
import { buildApp } from '../src/app.ts';
import type { ApiSettings } from '../src/api.ts';
import {
  accounts,
  siteKeys,
  sites,
  users,
  visits,
  widgetStatsDaily,
  withAccount,
  withoutAccount,
} from '../src/db/index.ts';
import { createAccountWithOwner } from '../src/modules/accounts/accounts.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { insertSession } from '../src/modules/auth/sessions.ts';
import { createVisit } from '../src/modules/widget/visits.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-022, tester: граничные случаи публичных адресов скрипта виджета.
// Origin (регистр, точка в конце, порты, punycode, двойной заголовок), ключи чужих
// и удалённых сайтов, CORS у ошибок, тела запросов, поля визита на пределе,
// повтор кода визита, счётчики при гонках и на смене дня, last_seen_at, пределы частоты
// со сдвигом часов.

// Генератор кода визита подменяется очередью: так проверяется повтор при совпадении
// через сам адрес /visits. Пустая очередь: настоящий генератор.
const codeQueue = vi.hoisted(() => ({ codes: [] as string[], calls: 0 }));
vi.mock('@saas/shared', async (importOriginal) => {
  const original = await importOriginal<typeof import('@saas/shared')>();
  return {
    ...original,
    generateVisitCode: () => {
      codeQueue.calls += 1;
      return codeQueue.codes.shift() ?? original.generateVisitCode();
    },
  };
});

const CABINET = 'https://cabinet.example.test';
const MINUTE = 60_000;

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
  vi.useRealTimers();
  codeQueue.codes = [];
  codeQueue.calls = 0;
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
      email: `t22-${counter}@example.test`,
      passwordHash: 'H',
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  const userId = user?.id ?? '';
  const accountId = await createAccountWithOwner({ ownerUserId: userId, name: 'Аккаунт' });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, accountId));
  return { cookie: `__Host-session=${sessionId}`, accountId };
}

async function newSite(
  app: FastifyInstance,
  domain: string,
  owner?: Owner,
): Promise<{ site: Site; owner: Owner }> {
  const who = owner ?? (await newOwner());
  const response = await app.inject({
    method: 'POST',
    url: '/api/sites',
    headers: { cookie: who.cookie, origin: CABINET },
    payload: { domain, metrikaCounterId: '' },
  });
  expect(response.statusCode).toBe(201);
  return { site: siteSchema.parse(response.json<{ site: unknown }>().site), owner: who };
}

type Route = 'settings' | 'load' | 'events' | 'visits';
const routes: Route[] = ['settings', 'load', 'events', 'visits'];
const okStatus: Record<Route, number> = { settings: 200, load: 204, events: 204, visits: 201 };

const validVisit = {
  platform: 'telegram',
  clientId: '1712345678901234567',
  utmSource: 'yandex',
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
  origin?: string | string[] | null;
  body?: unknown;
  ip?: string;
  contentType?: string;
};

function call(
  app: FastifyInstance,
  route: Route,
  siteKey: string,
  options: CallOptions = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string | string[]> = {};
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

async function statsOf(siteId: string) {
  return database.db.select().from(widgetStatsDaily).where(eq(widgetStatsDaily.siteId, siteId));
}

async function visitsOf(siteId: string) {
  return database.db.select().from(visits).where(eq(visits.siteId, siteId));
}

async function lastSeenOf(siteId: string): Promise<Date | null | undefined> {
  const [row] = await database.db
    .select({ lastSeenAt: sites.lastSeenAt })
    .from(sites)
    .where(eq(sites.id, siteId));
  return row?.lastSeenAt;
}

// Часы процесса подменяются только для Date: PGlite берёт now() из того же Date.now,
// поэтому сдвиг виден и пределам частоты, и базе.
function freezeClock(at: Date): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
}

function moveClock(ms: number): void {
  vi.setSystemTime(new Date(Date.now() + ms));
}

describe.each(routes)('адрес %s: Origin, граничные случаи', (route) => {
  it.each([
    ['точка в конце хоста', 'https://site.ru.'],
    ['заглавные буквы', 'https://SITE.ru'],
    ['заглавная схема', 'HTTPS://site.ru'],
    ['домен-приставка', 'https://evilsite.ru'],
    ['домен сайта внутри чужого', 'https://site.ru.evil.com'],
    ['часть домена', 'https://ru'],
    ['порт 443 явно', 'https://site.ru:443'],
    ['порт 8443', 'https://site.ru:8443'],
    ['http', 'http://site.ru'],
    ['http на 443', 'http://site.ru:443'],
    ['wss', 'wss://site.ru'],
    ['null', 'null'],
    ['пустой', ''],
    ['с логином', 'https://user@site.ru'],
    ['с косой в конце', 'https://site.ru/'],
    ['пробел впереди', ' https://site.ru'],
    ['два Origin через запятую', 'https://site.ru, https://site.ru'],
    ['два Origin: чужой и свой', 'https://evil.ru, https://site.ru'],
    ['двойной заголовок', ['https://site.ru', 'https://site.ru']],
    ['двойной заголовок: свой и чужой', ['https://site.ru', 'https://evil.ru']],
    ['IP вместо домена', 'https://127.0.0.1'],
    ['юникод в хосте', 'https://сайт.рф'],
  ])('%s (%s): 403 forbidden_origin, без CORS, ничего не пишет', async (_name, origin) => {
    const app = newApp();
    const { site } = await newSite(app, 'site.ru');

    const response = await call(app, route, site.siteKey, { origin });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'forbidden_origin' });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    expect(String(response.headers['vary'])).toMatch(/origin/i);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(await statsOf(site.id)).toEqual([]);
    expect(await visitsOf(site.id)).toEqual([]);
    expect(await lastSeenOf(site.id)).toBeNull();
  });

  it.each([
    ['точный домен', 'https://site.ru'],
    ['поддомен', 'https://www.site.ru'],
    ['поддомен поддомена', 'https://a.b.site.ru'],
    ['поддомен с дефисом', 'https://my-shop.site.ru'],
  ])('%s (%s): принимается, ACAO ровно этот Origin', async (_name, origin) => {
    const app = newApp();
    const { site } = await newSite(app, 'site.ru');

    const response = await call(app, route, site.siteKey, {
      origin,
      ...(route === 'visits' ? { body: { ...validVisit, pageUrl: `${origin}/p` } } : {}),
    });

    expect(response.statusCode).toBe(okStatus[route]);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('домен сайта на кириллице (хранится в punycode): punycode Origin проходит, юникод нет', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'сайт.рф');
    expect(site.domain).toBe('xn--80aswg.xn--p1ai');

    const ascii = await call(app, route, site.siteKey, { origin: 'https://xn--80aswg.xn--p1ai' });
    const sub = await call(app, route, site.siteKey, {
      origin: 'https://shop.xn--80aswg.xn--p1ai',
    });
    const unicode = await call(app, route, site.siteKey, { origin: 'https://сайт.рф' });

    expect(ascii.statusCode).toBe(okStatus[route]);
    expect(ascii.headers['access-control-allow-origin']).toBe('https://xn--80aswg.xn--p1ai');
    expect(sub.statusCode).toBe(okStatus[route]);
    // Браузер присылает хост в punycode; юникод в Origin не от браузера.
    expect(unicode.statusCode).toBe(403);
  });

  it('сайт www.site.ru не пускает Origin site.ru и чужой поддомен', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'www.site.ru');

    const bare = await call(app, route, site.siteKey, { origin: 'https://site.ru' });
    const sibling = await call(app, route, site.siteKey, { origin: 'https://shop.site.ru' });

    expect(bare.statusCode).toBe(403);
    expect(sibling.statusCode).toBe(403);
  });
});

describe('Origin с пустой частью перед доменом (https://.site.ru)', () => {
  // Известный предел (записан в заметки tester): originHost берёт хост из URL, а WHATWG URL
  // считает «.site.ru» допустимым хостом; суффикс «.site.ru» совпадает. Браузер такой Origin
  // прислать не может (страницы с таким хостом не открыть), а программа и так пришлёт
  // любой заголовок, в том числе https://site.ru. Последствий нет; тест фиксирует поведение,
  // чтобы изменение было замечено.
  it.each(['https://.site.ru', 'https://..site.ru', 'https://a..site.ru'])(
    '%s: сейчас принимается',
    async (origin) => {
      const app = newApp();
      const { site } = await newSite(app, 'site.ru');

      const response = await call(app, 'load', site.siteKey, { origin });

      expect(response.statusCode).toBe(204);
    },
  );
});

describe('ключ сайта: чужие и удалённые сайты', () => {
  it('после удаления сайта указатель ключа исчезает, все адреса 404', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'gone22.ru');
    const before = await database.db
      .select()
      .from(siteKeys)
      .where(eq(siteKeys.siteKey, site.siteKey));
    expect(before).toHaveLength(1);

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/sites/${site.id}`,
      headers: { cookie: owner.cookie, origin: CABINET },
    });
    expect(deleted.statusCode).toBe(204);

    const after = await database.db
      .select()
      .from(siteKeys)
      .where(eq(siteKeys.siteKey, site.siteKey));
    expect(after).toEqual([]);
    for (const route of routes) {
      const response = await call(app, route, site.siteKey, { origin: 'https://gone22.ru' });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'not_found' });
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('удалённый сайт чужого аккаунта с тем же доменом: ключ мёртв, живой сайт не задет', async () => {
    const app = newApp();
    const dead = await newSite(app, 'shared22.ru');
    const alive = await newSite(app, 'shared22.ru');
    await app.inject({
      method: 'DELETE',
      url: `/api/sites/${dead.site.id}`,
      headers: { cookie: dead.owner.cookie, origin: CABINET },
    });

    const response = await call(app, 'load', dead.site.siteKey, { origin: 'https://shared22.ru' });

    expect(response.statusCode).toBe(404);
    expect(await statsOf(alive.site.id)).toEqual([]);
  });

  it('ключ сайта A с Origin сайта B (другой аккаунт): 403, у B ничего не пишется', async () => {
    const app = newApp();
    const a = await newSite(app, 'a22.ru');
    const b = await newSite(app, 'b22.ru');

    for (const route of routes) {
      const response = await call(app, route, a.site.siteKey, { origin: 'https://b22.ru' });
      expect(response.statusCode).toBe(403);
    }
    expect(await statsOf(a.site.id)).toEqual([]);
    expect(await statsOf(b.site.id)).toEqual([]);
    expect(await visitsOf(b.site.id)).toEqual([]);
  });

  it('два аккаунта с одним доменом: ключ A пишет только в A', async () => {
    const app = newApp();
    const a = await newSite(app, 'same22.ru');
    const b = await newSite(app, 'same22.ru');
    const origin = 'https://same22.ru';

    expect((await call(app, 'load', a.site.siteKey, { origin })).statusCode).toBe(204);
    expect((await call(app, 'events', a.site.siteKey, { origin })).statusCode).toBe(204);
    const visit = await call(app, 'visits', a.site.siteKey, {
      origin,
      body: { ...validVisit, pageUrl: 'https://same22.ru/' },
    });
    expect(visit.statusCode).toBe(201);

    const [statsA] = await statsOf(a.site.id);
    expect(statsA).toMatchObject({ accountId: a.owner.accountId, loads: 1, opens: 1 });
    const [visitA] = await visitsOf(a.site.id);
    expect(visitA?.accountId).toBe(a.owner.accountId);
    expect(await statsOf(b.site.id)).toEqual([]);
    expect(await visitsOf(b.site.id)).toEqual([]);
    expect(await lastSeenOf(b.site.id)).toBeNull();
    // Под аккаунтом B данных A не видно.
    const seenByB = await withAccount(b.owner.accountId, async (tx) => ({
      visits: await tx.select().from(visits).where(eq(visits.siteId, a.site.id)),
      stats: await tx.select().from(widgetStatsDaily).where(eq(widgetStatsDaily.siteId, a.site.id)),
    }));
    expect(seenByB).toEqual({ visits: [], stats: [] });
  });

  it.each([
    ['ключ в нижнем регистре от настоящего', (key: string) => key.toLowerCase()],
    ['ключ в верхнем регистре от настоящего', (key: string) => key.toUpperCase()],
    ['ключ с пробелом', (key: string) => `${key.slice(0, 23)}%20`],
    ['ключ + символ', (key: string) => `${key}A`],
    ['ключ без символа', (key: string) => key.slice(0, 23)],
    ['ключ в кодировке адреса', (key: string) => encodeURIComponent(`${key.slice(0, 23)}é`)],
  ])('%s: 404', async (_name, change) => {
    const app = newApp();
    const { site } = await newSite(app, 'case22.ru');
    const key = change(site.siteKey);
    // Ключ мог совпасть с настоящим, если в нём не было букв нужного регистра.
    if (key === site.siteKey) {
      return;
    }

    const response = await call(app, 'settings', key, { origin: 'https://case22.ru' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });

  it('неизвестный ключ и чужой Origin: оба ответа без CORS, тело одной формы', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'shape22.ru');

    const unknown = await call(app, 'settings', 'Z'.repeat(24), { origin: 'https://shape22.ru' });
    const foreign = await call(app, 'settings', site.siteKey, { origin: 'https://evil.ru' });

    expect(Object.keys(unknown.json<object>())).toEqual(['error']);
    expect(Object.keys(foreign.json<object>())).toEqual(['error']);
    expect(unknown.headers['content-type']).toBe(foreign.headers['content-type']);
  });
});

describe('CORS', () => {
  it('ACAO только у успешных ответов: 400, 413, 429, 404 без него', async () => {
    const app = newApp({ visitsByIp: { limit: 1, windowMs: MINUTE } });
    const { site } = await newSite(app, 'cors22.ru');
    const origin = 'https://cors22.ru';

    const bad = await call(app, 'events', site.siteKey, { origin, body: { type: 'nope' } });
    const big = await call(app, 'events', site.siteKey, {
      origin,
      body: { type: 'open', pad: 'x'.repeat(5000) },
    });
    const missing = await call(app, 'events', 'Q'.repeat(24), { origin });
    await call(app, 'visits', site.siteKey, {
      origin,
      body: { ...validVisit, pageUrl: 'https://cors22.ru/' },
    });
    const limited = await call(app, 'visits', site.siteKey, {
      origin,
      body: { ...validVisit, pageUrl: 'https://cors22.ru/' },
    });

    expect([bad, big, missing, limited].map((response) => response.statusCode)).toEqual([
      400, 413, 404, 429,
    ]);
    for (const response of [bad, big, missing, limited]) {
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers['access-control-allow-credentials']).toBeUndefined();
      expect(response.headers['cache-control']).toBe('no-store');
    }
  });

  it('ACAO никогда не *, у успешного ответа без Allow-Credentials и Allow-Headers', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'star22.ru');

    const response = await call(app, 'settings', site.siteKey, { origin: 'https://star22.ru' });

    expect(response.headers['access-control-allow-origin']).toBe('https://star22.ru');
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
    expect(response.headers['access-control-allow-headers']).toBeUndefined();
    expect(response.headers['access-control-allow-methods']).toBeUndefined();
  });

  it.each(routes)('OPTIONS на %s: 404 без CORS', async (route) => {
    const app = newApp();
    const { site } = await newSite(app, 'opt22.ru');

    const response = await app.inject({
      method: 'OPTIONS',
      url: `/api/widget/${site.siteKey}/${route}`,
      headers: { origin: 'https://opt22.ru', 'access-control-request-method': 'POST' },
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.each([
    ['GET', '/api/sites'],
    ['GET', '/api/auth/me'],
    ['OPTIONS', '/api/sites'],
    ['GET', '/health'],
  ] as const)('адрес кабинета %s %s: без ACAO и с Origin сайта', async (method, url) => {
    const app = newApp();
    const { owner } = await newSite(app, 'cab22.ru');

    const response = await app.inject({
      method,
      url,
      headers: {
        cookie: owner.cookie,
        origin: 'https://cab22.ru',
        'access-control-request-method': 'GET',
      },
    });

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('cookie кабинета на адресе виджета ничего не меняют: работа по ключу', async () => {
    const app = newApp();
    const a = await newSite(app, 'cookie22.ru');
    const b = await newOwner();

    const response = await app.inject({
      method: 'POST',
      url: `/api/widget/${a.site.siteKey}/load`,
      headers: { origin: 'https://cookie22.ru', cookie: b.cookie },
      remoteAddress: '127.0.0.1',
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['set-cookie']).toBeUndefined();
    const [stats] = await statsOf(a.site.id);
    expect(stats?.accountId).toBe(a.owner.accountId);
  });
});

describe('тело запроса', () => {
  it.each([
    'text/plain',
    'text/plain;charset=UTF-8',
    'application/json',
    'application/json; charset=utf-8',
  ])('событие с типом %s: 204', async (contentType) => {
    const app = newApp();
    const { site } = await newSite(app, 'ct22.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://ct22.ru',
      body: { type: 'timer_show' },
      contentType,
    });

    expect(response.statusCode).toBe(204);
    expect((await statsOf(site.id))[0]?.timerShows).toBe(1);
  });

  it.each(['text/plain', 'application/json'])('визит с типом %s: 201', async (contentType) => {
    const app = newApp();
    const { site } = await newSite(app, 'vct22.ru');

    const response = await call(app, 'visits', site.siteKey, {
      origin: 'https://vct22.ru',
      body: { ...validVisit, pageUrl: 'https://vct22.ru/' },
      contentType,
    });

    expect(response.statusCode).toBe(201);
  });

  it.each([
    ['text/plain', '{"type":"open"'],
    ['application/json', '{"type":"open"'],
    ['text/plain', '{type:open}'],
    ['application/json', 'not json'],
    ['text/plain', 'null'],
    ['text/plain', '"open"'],
    ['text/plain', '["open"]'],
    ['text/plain', '42'],
    ['application/json', '[]'],
    ['application/json', ''],
  ])('битое или не объект (%s, %s): 400, ничего не пишется', async (contentType, raw) => {
    const app = newApp();
    const { site } = await newSite(app, 'broken22.ru');

    const events = await call(app, 'events', site.siteKey, {
      origin: 'https://broken22.ru',
      body: raw,
      contentType,
    });
    const visit = await call(app, 'visits', site.siteKey, {
      origin: 'https://broken22.ru',
      body: raw,
      contentType,
    });

    expect(events.statusCode).toBe(400);
    expect(visit.statusCode).toBe(400);
    expect(await statsOf(site.id)).toEqual([]);
    expect(await visitsOf(site.id)).toEqual([]);
  });

  it('событие без тела вовсе: 400', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'nobody22.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://nobody22.ru',
      body: undefined,
    });

    expect(response.statusCode).toBe(400);
  });

  it('неизвестный тип содержимого: 415, ничего не пишется', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'ct415-22.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://ct415-22.ru',
      body: 'type=open',
      contentType: 'application/x-www-form-urlencoded',
    });

    expect(response.statusCode).toBe(415);
    expect(await statsOf(site.id)).toEqual([]);
  });

  it('предел 4 КБ у событий и сигнала: ровно 4096 принимается, 4097 нет', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'size22.ru');
    const origin = 'https://size22.ru';
    const padded = (size: number) => {
      const base = JSON.stringify({ type: 'open', pad: '' });
      return JSON.stringify({ type: 'open', pad: 'x'.repeat(size - base.length) });
    };
    expect(padded(4096)).toHaveLength(4096);

    const atLimit = await call(app, 'events', site.siteKey, { origin, body: padded(4096) });
    const over = await call(app, 'events', site.siteKey, { origin, body: padded(4097) });
    const loadOver = await call(app, 'load', site.siteKey, { origin, body: padded(4097) });

    expect(atLimit.statusCode).toBe(204);
    expect(over.statusCode).toBe(413);
    expect(loadOver.statusCode).toBe(413);
    const [stats] = await statsOf(site.id);
    expect(stats).toMatchObject({ opens: 1, loads: 0 });
  });

  it('предел 10 КБ у визита: полный визит на пределах полей проходит, больше 10240 — 413', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'vsize22.ru');
    const origin = 'https://vsize22.ru';
    const longUrl = (prefix: string) =>
      `${prefix}${'a'.repeat(widgetApiLimits.url - prefix.length)}`;
    const full = {
      platform: 'max',
      clientId: '1'.repeat(widgetApiLimits.clientId),
      utmSource: 's'.repeat(widgetApiLimits.utm),
      utmMedium: 'm'.repeat(widgetApiLimits.utm),
      utmCampaign: 'c'.repeat(widgetApiLimits.utm),
      utmContent: 'n'.repeat(widgetApiLimits.utm),
      utmTerm: 't'.repeat(widgetApiLimits.utm),
      yclid: 'y'.repeat(widgetApiLimits.yclid),
      referrer: longUrl('https://ya.ru/'),
      landingUrl: longUrl('https://vsize22.ru/l/'),
      pageUrl: longUrl('https://vsize22.ru/p/'),
    };
    const text = JSON.stringify(full);
    expect(text.length).toBeGreaterThan(4096);
    expect(text.length).toBeLessThanOrEqual(10_240);

    const ok = await call(app, 'visits', site.siteKey, { origin, body: text });
    const over = await call(app, 'visits', site.siteKey, {
      origin,
      body: JSON.stringify({ ...full, pad: 'x'.repeat(10_240 - text.length) }),
    });

    expect(ok.statusCode).toBe(201);
    expect(over.statusCode).toBe(413);
    const rows = await visitsOf(site.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      clientIdYm: full.clientId,
      utmTerm: full.utmTerm,
      yclid: full.yclid,
      pageUrl: full.pageUrl,
    });
  });

  it('лишние поля в событии отбрасываются: 204', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'extra22.ru');

    const response = await call(app, 'events', site.siteKey, {
      origin: 'https://extra22.ru',
      body: { type: 'exit_show', accountId: 'x', siteId: 'y', count: 1000 },
    });

    expect(response.statusCode).toBe(204);
    const [stats] = await statsOf(site.id);
    expect(stats).toMatchObject({ exitShows: 1, opens: 0, loads: 0, timerShows: 0 });
  });

  it.each(['text/plain', 'application/json'])(
    '__proto__ в теле (%s): прототип не загрязняется, лишнего не пишется',
    async (contentType) => {
      const app = newApp();
      const { site } = await newSite(app, `proto22-${contentType.length}.ru`);
      const origin = `https://proto22-${contentType.length}.ru`;

      const event = await call(app, 'events', site.siteKey, {
        origin,
        body: '{"type":"open","__proto__":{"polluted":"yes","type":"exit_show"}}',
        contentType,
      });
      const visit = await call(app, 'visits', site.siteKey, {
        origin,
        body: `{"platform":"max","pageUrl":"${origin}/","__proto__":{"polluted":"yes","utmSource":"evil"},"constructor":{"prototype":{"polluted":"yes"}}}`,
        contentType,
      });

      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      // text/plain: JSON.parse делает __proto__ обычным полем, схема его отбрасывает.
      // application/json: разборщик Fastify отклоняет __proto__ сам (400).
      const expected = contentType === 'text/plain' ? [204, 201] : [400, 400];
      expect([event.statusCode, visit.statusCode]).toEqual(expected);
      const [stats] = await statsOf(site.id);
      expect(stats?.exitShows ?? 0).toBe(0);
      expect(stats?.opens ?? 0).toBe(contentType === 'text/plain' ? 1 : 0);
      for (const row of await visitsOf(site.id)) {
        expect(row.utmSource).toBeNull();
      }
    },
  );
});

describe('визит: поля', () => {
  it.each([
    ['javascript: в pageUrl', { pageUrl: 'javascript:alert(1)' }],
    ['JavaScript: заглавными', { pageUrl: 'JavaScript:alert(1)' }],
    ['пробел и javascript:', { pageUrl: ' javascript:alert(1)' }],
    ['data: в landingUrl', { landingUrl: 'data:text/html,<script>alert(1)</script>' }],
    ['file: в referrer', { referrer: 'file:///etc/passwd' }],
    ['vbscript: в referrer', { referrer: 'vbscript:msgbox(1)' }],
    ['ftp: в pageUrl', { pageUrl: 'ftp://site.ru/' }],
    ['адрес без схемы', { pageUrl: '//site.ru/page' }],
    ['адрес 2049', { pageUrl: `https://site.ru/${'a'.repeat(2049 - 'https://site.ru/'.length)}` }],
    ['utm 257', { utmCampaign: 'c'.repeat(257) }],
    ['yclid 65', { yclid: '1'.repeat(65) }],
    ['ClientID 41 цифра', { clientId: '1'.repeat(41) }],
    ['ClientID с буквами', { clientId: '123abc' }],
    ['ClientID дробью', { clientId: '1.5' }],
    ['ClientID отрицательный', { clientId: '-1' }],
    ['ClientID числом', { clientId: 1712345678 }],
    ['мессенджер Telegram с заглавной', { platform: 'Telegram' }],
    ['мессенджер TELEGRAM', { platform: 'TELEGRAM' }],
    ['мессенджер пустой', { platform: '' }],
    ['мессенджер vk', { platform: 'vk' }],
    ['мессенджер массивом', { platform: ['telegram'] }],
    ['без pageUrl', { pageUrl: undefined }],
    ['pageUrl null', { pageUrl: null }],
    ['utm объектом', { utmSource: { a: 1 } }],
  ])('%s: 400 validation_error, визита нет', async (_name, change) => {
    const app = newApp();
    const { site } = await newSite(app, 'fields22.ru');

    const response = await call(app, 'visits', site.siteKey, {
      origin: 'https://fields22.ru',
      body: { ...validVisit, ...change },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string }>().error).toBe('validation_error');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(await visitsOf(site.id)).toEqual([]);
  });

  it.each(['telegram', 'max'])(
    'мессенджер %s: визит создаётся с этой платформой',
    async (platform) => {
      const app = newApp();
      const { site } = await newSite(app, `pl-${platform}22.ru`);

      const response = await call(app, 'visits', site.siteKey, {
        origin: `https://pl-${platform}22.ru`,
        body: { platform, pageUrl: `https://pl-${platform}22.ru/` },
      });

      expect(response.statusCode).toBe(201);
      const [row] = await visitsOf(site.id);
      expect(row?.platform).toBe(platform);
    },
  );

  it('только обязательные поля: остальное null; http-адрес страницы допустим', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'min22.ru');

    const response = await call(app, 'visits', site.siteKey, {
      origin: 'https://min22.ru',
      body: { platform: 'max', pageUrl: 'http://min22.ru/' },
    });

    expect(response.statusCode).toBe(201);
    const [row] = await visitsOf(site.id);
    expect(row).toMatchObject({
      clientIdYm: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      yclid: null,
      referrer: null,
      landingUrl: null,
      pageUrl: 'http://min22.ru/',
    });
  });

  it('пробелы вокруг меток обрезаются; метка из пробелов на пределе+1 проходит как обрезанная', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'trim22.ru');

    const response = await call(app, 'visits', site.siteKey, {
      origin: 'https://trim22.ru',
      body: { ...validVisit, utmSource: '  yandex  ', utmTerm: ` ${'t'.repeat(256)} ` },
    });

    expect(response.statusCode).toBe(201);
    const [row] = await visitsOf(site.id);
    expect(row?.utmSource).toBe('yandex');
    expect(row?.utmTerm).toBe('t'.repeat(256));
  });

  it('expires_at ровно +7 дней от времени создания (часы подменены)', async () => {
    const start = new Date('2026-12-07T10:00:00Z');
    freezeClock(start);
    const app = newApp();
    const { site } = await newSite(app, 'exp22.ru');

    const response = await call(app, 'visits', site.siteKey, {
      origin: 'https://exp22.ru',
      body: { ...validVisit, pageUrl: 'https://exp22.ru/' },
    });

    expect(response.statusCode).toBe(201);
    const [row] = await visitsOf(site.id);
    expect(row?.createdAt.toISOString()).toBe(start.toISOString());
    expect(row?.expiresAt.toISOString()).toBe('2026-12-14T10:00:00.000Z');
  });

  it('код совпал с уже выданным в аккаунте: сервер берёт новый, ответ 201', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'dup22.ru');
    const origin = 'https://dup22.ru';
    const body = { ...validVisit, pageUrl: 'https://dup22.ru/' };
    const taken = 'Dup22Code0000000';

    codeQueue.codes = [taken];
    const first = await call(app, 'visits', site.siteKey, { origin, body });
    expect(createVisitResponseSchema.parse(first.json()).code).toBe(taken);

    codeQueue.codes = [taken, taken, 'Fresh22Code00000'];
    codeQueue.calls = 0;
    const second = await call(app, 'visits', site.siteKey, { origin, body });

    expect(second.statusCode).toBe(201);
    expect(createVisitResponseSchema.parse(second.json()).code).toBe('Fresh22Code00000');
    expect(codeQueue.calls).toBe(3);
    const codes = (await visitsOf(site.id)).map((row) => row.code).sort();
    expect(codes).toEqual(['Dup22Code0000000', 'Fresh22Code00000']);
  });

  it('код всё время совпадает: 500 без подробностей, лишних визитов нет', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'dup5-22.ru');
    const origin = 'https://dup5-22.ru';
    const body = { ...validVisit, pageUrl: 'https://dup5-22.ru/' };
    const taken = 'Always22Code0000';
    codeQueue.codes = [taken];
    await call(app, 'visits', site.siteKey, { origin, body });

    codeQueue.codes = Array.from({ length: 10 }, () => taken);
    codeQueue.calls = 0;
    const response = await call(app, 'visits', site.siteKey, { origin, body });

    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain(taken);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(codeQueue.calls).toBe(5);
    expect(await visitsOf(site.id)).toHaveLength(1);
  });

  it('один и тот же код допустим в разных аккаунтах (уникальность внутри аккаунта)', async () => {
    const app = newApp();
    const a = await newSite(app, 'ca22.ru');
    const b = await newSite(app, 'cb22.ru');
    const same = 'Same22Code000000';

    codeQueue.codes = [same];
    const first = await call(app, 'visits', a.site.siteKey, {
      origin: 'https://ca22.ru',
      body: { ...validVisit, pageUrl: 'https://ca22.ru/' },
    });
    codeQueue.codes = [same];
    const second = await call(app, 'visits', b.site.siteKey, {
      origin: 'https://cb22.ru',
      body: { ...validVisit, pageUrl: 'https://cb22.ru/' },
    });

    expect(createVisitResponseSchema.parse(first.json()).code).toBe(same);
    expect(createVisitResponseSchema.parse(second.json()).code).toBe(same);
  });

  it('createVisit с чужим сайтом под своим аккаунтом не создаёт визит', async () => {
    const app = newApp();
    const a = await newSite(app, 'fa22.ru');
    const b = await newSite(app, 'fb22.ru');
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
      pageUrl: 'https://fa22.ru/',
    };

    await expect(
      withAccount(a.owner.accountId, (tx) => createVisit(tx, a.owner.accountId, b.site.id, input)),
    ).rejects.toThrow();
    expect(await visitsOf(b.site.id)).toEqual([]);
  });
});

describe('счётчики', () => {
  it('одновременные события всех видов на двух сайтах: точные суммы, по строке на сайт', async () => {
    const app = newApp();
    const one = await newSite(app, 'race1-22.ru');
    const two = await newSite(app, 'race2-22.ru');
    const burst = (siteKey: string, origin: string, n: Record<string, number>) => [
      ...Array.from({ length: n['loads'] ?? 0 }, () => call(app, 'load', siteKey, { origin })),
      ...(['open', 'timer_show', 'exit_show'] as const).flatMap((type) =>
        Array.from({ length: n[type] ?? 0 }, () =>
          call(app, 'events', siteKey, { origin, body: { type } }),
        ),
      ),
    ];

    const responses = await Promise.all([
      ...burst(one.site.siteKey, 'https://race1-22.ru', {
        loads: 17,
        open: 13,
        timer_show: 11,
        exit_show: 7,
      }),
      ...burst(two.site.siteKey, 'https://race2-22.ru', {
        loads: 5,
        open: 3,
        timer_show: 2,
        exit_show: 19,
      }),
    ]);

    expect(responses.every((response) => response.statusCode === 204)).toBe(true);
    const rowsOne = await statsOf(one.site.id);
    const rowsTwo = await statsOf(two.site.id);
    expect(rowsOne).toHaveLength(1);
    expect(rowsTwo).toHaveLength(1);
    expect(rowsOne[0]).toMatchObject({ loads: 17, opens: 13, timerShows: 11, exitShows: 7 });
    expect(rowsTwo[0]).toMatchObject({ loads: 5, opens: 3, timerShows: 2, exitShows: 19 });
  });

  it('смена дня по часовому поясу аккаунта: 23:59:58 и 00:00:02 по Москве — разные дни', async () => {
    // 20:59:58 UTC = 23:59:58 MSK; по UTC оба события в один день 2026-12-07.
    freezeClock(new Date('2026-12-07T20:59:58Z'));
    const app = newApp();
    const { site, owner } = await newSite(app, 'midnight22.ru');
    await database.db
      .update(accounts)
      .set({ timezone: 'Europe/Moscow' })
      .where(eq(accounts.id, owner.accountId));
    const origin = 'https://midnight22.ru';

    await call(app, 'events', site.siteKey, { origin, body: { type: 'open' } });
    await call(app, 'load', site.siteKey, { origin });
    moveClock(4000);
    await call(app, 'events', site.siteKey, { origin, body: { type: 'open' } });
    await call(app, 'events', site.siteKey, { origin, body: { type: 'open' } });

    const rows = (await statsOf(site.id)).sort((a, b) => a.date.localeCompare(b.date));
    expect(rows.map((row) => [row.date, row.opens, row.loads])).toEqual([
      ['2026-12-07', 1, 1],
      ['2026-12-08', 2, 0],
    ]);
  });

  it('день по часовому поясу аккаунта, а не UTC: аккаунт на UTC-11 в 05:00 UTC пишет вчера', async () => {
    freezeClock(new Date('2026-12-08T05:00:00Z'));
    const app = newApp();
    const { site, owner } = await newSite(app, 'west22.ru');
    await database.db
      .update(accounts)
      .set({ timezone: 'Pacific/Pago_Pago' })
      .where(eq(accounts.id, owner.accountId));

    await call(app, 'events', site.siteKey, {
      origin: 'https://west22.ru',
      body: { type: 'timer_show' },
    });

    const [row] = await statsOf(site.id);
    expect(row?.date).toBe('2026-12-07');
  });

  it('вчерашняя строка не трогается, сегодня — новая строка', async () => {
    freezeClock(new Date('2026-12-08T12:00:00Z'));
    const app = newApp();
    const { site, owner } = await newSite(app, 'yday22.ru');
    await database.db.insert(widgetStatsDaily).values({
      accountId: owner.accountId,
      siteId: site.id,
      date: '2026-12-07',
      loads: 100,
      opens: 50,
    });

    await call(app, 'load', site.siteKey, { origin: 'https://yday22.ru' });

    const rows = (await statsOf(site.id)).sort((a, b) => a.date.localeCompare(b.date));
    expect(rows.map((row) => [row.date, row.loads, row.opens])).toEqual([
      ['2026-12-07', 100, 50],
      ['2026-12-08', 1, 0],
    ]);
  });
});

describe('last_seen_at: не чаще раза в 5 минут', () => {
  it('часы подменены: 4:59 после записи не пишет, 5:01 пишет', async () => {
    const start = new Date('2026-12-07T09:00:00Z');
    freezeClock(start);
    const app = newApp();
    const { site } = await newSite(app, 'seen22.ru');
    const origin = 'https://seen22.ru';

    await call(app, 'load', site.siteKey, { origin });
    expect((await lastSeenOf(site.id))?.toISOString()).toBe(start.toISOString());

    moveClock(4 * MINUTE + 59_000);
    await call(app, 'load', site.siteKey, { origin });
    expect((await lastSeenOf(site.id))?.toISOString()).toBe(start.toISOString());

    moveClock(2000);
    await call(app, 'load', site.siteKey, { origin });
    expect((await lastSeenOf(site.id))?.toISOString()).toBe('2026-12-07T09:05:01.000Z');

    // Загрузки считаются всегда, даже когда время сигнала не пишется.
    const [stats] = await statsOf(site.id);
    expect(stats?.loads).toBe(3);
  });

  it('события, настройки и визиты время сигнала не трогают', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'noseen22.ru');
    const origin = 'https://noseen22.ru';

    await call(app, 'settings', site.siteKey, { origin });
    await call(app, 'events', site.siteKey, { origin });
    await call(app, 'visits', site.siteKey, {
      origin,
      body: { ...validVisit, pageUrl: 'https://noseen22.ru/' },
    });

    expect(await lastSeenOf(site.id)).toBeNull();
  });

  it('одновременные загрузки: все 204, время сигнала записано', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'seenrace22.ru');

    const responses = await Promise.all(
      Array.from({ length: 15 }, () =>
        call(app, 'load', site.siteKey, { origin: 'https://seenrace22.ru' }),
      ),
    );

    expect(responses.every((response) => response.statusCode === 204)).toBe(true);
    expect(await lastSeenOf(site.id)).toBeInstanceOf(Date);
    expect((await statsOf(site.id))[0]?.loads).toBe(15);
  });
});

describe('пределы частоты (часы подменены)', () => {
  it('по IP: после окна снова пускает', async () => {
    freezeClock(new Date('2026-12-07T09:00:00Z'));
    const app = newApp({ byIp: { limit: 2, windowMs: MINUTE } });
    const { site } = await newSite(app, 'ipw22.ru');
    const origin = 'https://ipw22.ru';

    const first = [
      await call(app, 'load', site.siteKey, { origin }),
      await call(app, 'settings', site.siteKey, { origin }),
      await call(app, 'events', site.siteKey, { origin }),
    ].map((response) => response.statusCode);
    moveClock(MINUTE - 1000);
    const stillLimited = await call(app, 'load', site.siteKey, { origin });
    moveClock(1000);
    const after = await call(app, 'load', site.siteKey, { origin });

    expect(first).toEqual([204, 200, 429]);
    expect(stillLimited.statusCode).toBe(429);
    expect(after.statusCode).toBe(204);
  });

  it('по IP: запрет не пишет в базу и не трогает чужой сайт с другого IP', async () => {
    const app = newApp({ byIp: { limit: 1, windowMs: MINUTE } });
    const a = await newSite(app, 'ipa22.ru');
    const b = await newSite(app, 'ipb22.ru');

    await call(app, 'load', a.site.siteKey, { origin: 'https://ipa22.ru', ip: '10.9.0.1' });
    const blocked = await call(app, 'load', b.site.siteKey, {
      origin: 'https://ipb22.ru',
      ip: '10.9.0.1',
    });
    const other = await call(app, 'load', b.site.siteKey, {
      origin: 'https://ipb22.ru',
      ip: '10.9.0.2',
    });

    expect(blocked.statusCode).toBe(429);
    expect(other.statusCode).toBe(204);
    expect((await statsOf(b.site.id))[0]?.loads).toBe(1);
  });

  it('по IP: IPv4 в записи IPv6 считается как тот же IPv4', async () => {
    const app = newApp({ byIp: { limit: 1, windowMs: MINUTE } });
    const { site } = await newSite(app, 'mapped22.ru');
    const origin = 'https://mapped22.ru';

    const first = await call(app, 'load', site.siteKey, { origin, ip: '10.8.0.1' });
    const second = await call(app, 'load', site.siteKey, { origin, ip: '::ffff:10.8.0.1' });

    expect([first.statusCode, second.statusCode]).toEqual([204, 429]);
  });

  it('по сайту: после окна снова пускает; чужой Origin тоже расходует предел сайта', async () => {
    freezeClock(new Date('2026-12-07T09:00:00Z'));
    const app = newApp({ bySiteKey: { limit: 2, windowMs: MINUTE } });
    const { site } = await newSite(app, 'skw22.ru');

    const evil = await call(app, 'load', site.siteKey, {
      origin: 'https://evil.ru',
      ip: '10.7.0.1',
    });
    const ok = await call(app, 'load', site.siteKey, {
      origin: 'https://skw22.ru',
      ip: '10.7.0.2',
    });
    const limited = await call(app, 'load', site.siteKey, {
      origin: 'https://skw22.ru',
      ip: '10.7.0.3',
    });
    moveClock(MINUTE);
    const after = await call(app, 'load', site.siteKey, {
      origin: 'https://skw22.ru',
      ip: '10.7.0.4',
    });

    expect([evil, ok, limited, after].map((response) => response.statusCode)).toEqual([
      403, 204, 429, 204,
    ]);
    expect((await statsOf(site.id))[0]?.loads).toBe(2);
  });

  it('по сайту: неизвестные ключи предел сайта не расходуют', async () => {
    const app = newApp({ bySiteKey: { limit: 1, windowMs: MINUTE } });
    const { site } = await newSite(app, 'skn22.ru');

    for (let i = 0; i < 5; i += 1) {
      await call(app, 'load', 'N'.repeat(24), {
        origin: 'https://skn22.ru',
        ip: `10.6.0.${i + 1}`,
      });
    }
    const response = await call(app, 'load', site.siteKey, { origin: 'https://skn22.ru' });

    expect(response.statusCode).toBe(204);
  });

  it('визиты: после окна снова пускает; запрет визита не расходует ничего в базе', async () => {
    freezeClock(new Date('2026-12-07T09:00:00Z'));
    const app = newApp({ visitsByIp: { limit: 1, windowMs: MINUTE } });
    const { site } = await newSite(app, 'vw22.ru');
    const origin = 'https://vw22.ru';
    const body = { ...validVisit, pageUrl: 'https://vw22.ru/' };

    const first = await call(app, 'visits', site.siteKey, { origin, body });
    const second = await call(app, 'visits', site.siteKey, { origin, body });
    const otherIp = await call(app, 'visits', site.siteKey, { origin, body, ip: '10.5.0.9' });
    moveClock(MINUTE);
    const after = await call(app, 'visits', site.siteKey, { origin, body });

    expect([first, second, otherIp, after].map((response) => response.statusCode)).toEqual([
      201, 429, 201, 201,
    ]);
    expect(second.json()).toEqual({ error: 'too_many_requests' });
    expect(await visitsOf(site.id)).toHaveLength(3);
  });

  it('визиты: неверное тело тоже расходует предел визитов', async () => {
    const app = newApp({ visitsByIp: { limit: 1, windowMs: MINUTE } });
    const { site } = await newSite(app, 'vbad22.ru');
    const origin = 'https://vbad22.ru';

    const bad = await call(app, 'visits', site.siteKey, { origin, body: { platform: 'x' } });
    const good = await call(app, 'visits', site.siteKey, {
      origin,
      body: { ...validVisit, pageUrl: 'https://vbad22.ru/' },
    });

    expect([bad.statusCode, good.statusCode]).toEqual([400, 429]);
  });

  it('пределы у каждого приложения свои (счётчики не общие)', async () => {
    const first = newApp({ byIp: { limit: 1, windowMs: MINUTE } });
    const second = newApp({ byIp: { limit: 1, windowMs: MINUTE } });
    const { site } = await newSite(first, 'apps22.ru');
    const origin = 'https://apps22.ru';

    const a = await call(first, 'load', site.siteKey, { origin });
    const b = await call(second, 'load', site.siteKey, { origin });

    expect([a.statusCode, b.statusCode]).toEqual([204, 204]);
  });
});

describe('настройки: ответ', () => {
  it('нет полей с номерами и ключом, только settings, metrikaCounterId, messengers', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'keys22.ru');

    const response = await call(app, 'settings', site.siteKey, { origin: 'https://keys22.ru' });

    expect(Object.keys(response.json<object>()).sort()).toEqual([
      'messengers',
      'metrikaCounterId',
      'settings',
    ]);
    expect(response.body).not.toMatch(/account|siteId|site_id|siteKey|domain/i);
    expect(response.headers['content-type']).toMatch(/application\/json/);
  });

  it('POST на настройки и GET на изменяющие адреса: не обрабатываются', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'method22.ru');
    const origin = 'https://method22.ru';

    const post = await app.inject({
      method: 'POST',
      url: `/api/widget/${site.siteKey}/settings`,
      headers: { origin },
    });
    const getLoad = await app.inject({
      method: 'GET',
      url: `/api/widget/${site.siteKey}/load`,
      headers: { origin },
    });

    expect(post.statusCode).toBe(404);
    expect(getLoad.statusCode).toBe(404);
    expect(await lastSeenOf(site.id)).toBeNull();
  });
});

describe('база: права saas_app', () => {
  it('saas_app не меняет в sites ничего, кроме last_seen_at', async () => {
    const app = newApp();
    const { site, owner } = await newSite(app, 'grant22.ru');

    const error = await withAccount(owner.accountId, (tx) =>
      tx.execute(sql`update sites set site_key = ${'A'.repeat(24)} where id = ${site.id}`),
    ).then(
      () => null,
      (rejected: unknown) => rejected,
    );

    expect(error).not.toBeNull();
    const [row] = await database.db.select().from(sites).where(eq(sites.id, site.id));
    expect(row?.siteKey).toBe(site.siteKey);
  });

  it('saas_app не меняет и не удаляет указатель site_keys', async () => {
    const app = newApp();
    const { site } = await newSite(app, 'ptr22.ru');

    const update = await withoutAccount((tx) =>
      tx.execute(sql`update site_keys set site_key = site_key where site_id = ${site.id}`),
    ).then(
      () => null,
      (rejected: unknown) => rejected,
    );
    const remove = await withoutAccount((tx) =>
      tx.execute(sql`delete from site_keys where site_id = ${site.id}`),
    ).then(
      () => null,
      (rejected: unknown) => rejected,
    );

    expect(update).not.toBeNull();
    expect(remove).not.toBeNull();
  });
});
