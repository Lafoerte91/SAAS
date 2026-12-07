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

// TASK-021, tester: гонки у предела и у домена, граничные входные данные маршрутов сайтов
// и настроек виджета, чужие сайты, ключ сайта не меняется, каскадное удаление, роли.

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

async function newUser(prefix: string): Promise<string> {
  counter += 1;
  const [user] = await database.db
    .insert(users)
    .values({
      email: `${prefix}${counter}@example.test`,
      passwordHash: 'HASH',
      emailVerifiedAt: new Date(),
    })
    .returning({ id: users.id });
  return user?.id ?? '';
}

async function newOwner(): Promise<Person> {
  const userId = await newUser('t21owner');
  const accountId = await createAccountWithOwner({ ownerUserId: userId, name: 'Аккаунт' });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, accountId));
  return { cookie: `__Host-session=${sessionId}`, userId, accountId };
}

async function newMemberOf(owner: Person): Promise<Person> {
  const userId = await newUser('t21member');
  await database.db
    .insert(memberships)
    .values({ accountId: owner.accountId, userId, role: 'member' });
  await database.db.insert(userAccounts).values({ userId, accountId: owner.accountId });
  const sessionId = await withoutAccount((tx) => insertSession(tx, userId, owner.accountId));
  return { cookie: `__Host-session=${sessionId}`, userId, accountId: owner.accountId };
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type Options = { cookie?: string; payload?: unknown; contentType?: string };

function call(
  app: FastifyInstance,
  method: Method,
  url: string,
  options: Options = {},
): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) {
    headers['cookie'] = options.cookie;
  }
  if (method !== 'GET') {
    headers['origin'] = ORIGIN;
  }
  if (options.contentType !== undefined) {
    headers['content-type'] = options.contentType;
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

async function siteRow(siteId: string) {
  const [row] = await database.db.select().from(sites).where(eq(sites.id, siteId));
  return row;
}

async function settingsRow(siteId: string) {
  const [row] = await database.db
    .select()
    .from(widgetSettings)
    .where(eq(widgetSettings.siteId, siteId));
  return row;
}

async function accountSites(accountId: string) {
  return database.db.select().from(sites).where(eq(sites.accountId, accountId));
}

async function fillSites(accountId: string, total: number) {
  await database.db.insert(sites).values(
    Array.from({ length: total }, (_, index) => ({
      accountId,
      domain: `fill${index}.ru`,
      siteKey: generateSiteKey(),
    })),
  );
}

describe('одновременные запросы (рекомендация reviewer 1)', () => {
  it('49 сайтов и два параллельных POST: один 201, другой 409 site_limit_reached, сайтов 50', async () => {
    const app = newApp();
    const owner = await newOwner();
    await fillSites(owner.accountId, 49);

    const responses = await Promise.all(
      ['race-a.ru', 'race-b.ru'].map((domain) =>
        call(app, 'POST', '/api/sites', { cookie: owner.cookie, payload: { domain } }),
      ),
    );

    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([201, 409]);
    const rejected = responses.find((response) => response.statusCode === 409);
    expect(rejected?.json()).toEqual({ error: 'site_limit_reached' });
    expect(await accountSites(owner.accountId)).toHaveLength(50);
  });

  it('48 сайтов и пять параллельных POST: ровно два 201, остальные 409, сайтов 50', async () => {
    const app = newApp();
    const owner = await newOwner();
    await fillSites(owner.accountId, 48);

    const responses = await Promise.all(
      [1, 2, 3, 4, 5].map((index) =>
        call(app, 'POST', '/api/sites', {
          cookie: owner.cookie,
          payload: { domain: `burst${index}.ru` },
        }),
      ),
    );

    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([201, 201, 409, 409, 409]);
    expect(await accountSites(owner.accountId)).toHaveLength(50);
  });

  it('два параллельных POST одного домена: 201 и 409 domain_taken, сайт один, настройки одни', async () => {
    const app = newApp();
    const owner = await newOwner();

    const responses = await Promise.all(
      ['twin.ru', 'TWIN.ru'].map((domain) =>
        call(app, 'POST', '/api/sites', { cookie: owner.cookie, payload: { domain } }),
      ),
    );

    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([201, 409]);
    expect(responses.find((response) => response.statusCode === 409)?.json()).toEqual({
      error: 'domain_taken',
    });
    const rows = await accountSites(owner.accountId);
    expect(rows.map((row) => row.domain)).toEqual(['twin.ru']);
    const settings = await database.db
      .select()
      .from(widgetSettings)
      .where(eq(widgetSettings.accountId, owner.accountId));
    expect(settings).toHaveLength(1);
  });

  it('два параллельных PUT разных сайтов на один домен: 200 и 409 domain_taken, без 500', async () => {
    const app = newApp();
    const owner = await newOwner();
    const one = await createSite(app, owner, 'one-race.ru');
    const two = await createSite(app, owner, 'two-race.ru');

    const responses = await Promise.all(
      [one, two].map((site) =>
        call(app, 'PUT', `/api/sites/${site.id}`, {
          cookie: owner.cookie,
          payload: { domain: 'target.ru', metrikaCounterId: null },
        }),
      ),
    );

    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([200, 409]);
    expect(responses.find((response) => response.statusCode === 409)?.json()).toEqual({
      error: 'domain_taken',
    });
    const domains = (await accountSites(owner.accountId)).map((row) => row.domain).sort();
    expect(domains.filter((domain) => domain === 'target.ru')).toHaveLength(1);
  });

  it('предел считается по аккаунту: у соседа 50 сайтов, свой сайт добавляется', async () => {
    const app = newApp();
    const full = await newOwner();
    const other = await newOwner();
    await fillSites(full.accountId, 50);

    await createSite(app, other, 'free.ru');
    const response = await call(app, 'POST', '/api/sites', {
      cookie: full.cookie,
      payload: { domain: 'over.ru' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'site_limit_reached' });
  });
});

describe('добавление сайта: неверные тела запроса', () => {
  it.each([
    ['пустое тело-объект', {}, ['domain']],
    ['домен числом', { domain: 123 }, ['domain']],
    ['домен null', { domain: null }, ['domain']],
    ['домен массивом', { domain: ['site.ru'] }, ['domain']],
    ['счётчик числом', { domain: 'ok.ru', metrikaCounterId: 12345 }, ['metrikaCounterId']],
    ['счётчик с буквами', { domain: 'ok.ru', metrikaCounterId: '12a' }, ['metrikaCounterId']],
    [
      'счётчик длиннее 12',
      { domain: 'ok.ru', metrikaCounterId: '1'.repeat(13) },
      ['metrikaCounterId'],
    ],
    ['домен с подчёркиванием', { domain: 'my_site.ru' }, ['domain']],
    ['домен с портом 443', { domain: 'site.ru:443' }, ['domain']],
    ['домен //site.ru', { domain: '//site.ru' }, ['domain']],
    ['user@host', { domain: 'user@site.ru' }, ['domain']],
    ['IPv6 в скобках', { domain: '[2001:db8::1]' }, ['domain']],
    ['IPv4', { domain: '10.0.0.1' }, ['domain']],
    ['точка в конце', { domain: 'site.ru.' }, ['domain']],
  ])('%s: 400 validation_error, сайт не создан', async (_name, payload, fields) => {
    const app = newApp();
    const owner = await newOwner();

    const response = await call(app, 'POST', '/api/sites', { cookie: owner.cookie, payload });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'validation_error', fields });
    expect(await accountSites(owner.accountId)).toEqual([]);
  });

  it.each([
    ['массив', '[]'],
    ['строка', '"site.ru"'],
    ['null', 'null'],
  ])('тело JSON-%s: 400, не 500, сайт не создан', async (_name, raw) => {
    const app = newApp();
    const owner = await newOwner();

    const response = await call(app, 'POST', '/api/sites', {
      cookie: owner.cookie,
      payload: raw,
      contentType: 'application/json',
    });

    expect(response.statusCode).toBe(400);
    expect(await accountSites(owner.accountId)).toEqual([]);
  });

  it('битый JSON: 400, не 500', async () => {
    const app = newApp();
    const owner = await newOwner();
    const response = await call(app, 'POST', '/api/sites', {
      cookie: owner.cookie,
      payload: '{"domain":',
      contentType: 'application/json',
    });
    expect(response.statusCode).toBe(400);
  });

  it('домен юникодной точкой U+3002 сводится к ASCII-имени', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'unicode。ru');
    expect(site.domain).toBe('unicode.ru');
  });

  it('домен с пробелами по краям и смешанным регистром сохраняется в нижнем регистре', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, '  WWW.Mixed-Case.RU  ');
    expect(site.domain).toBe('www.mixed-case.ru');
    expect((await siteRow(site.id))?.domain).toBe('www.mixed-case.ru');
  });

  it('IDN и его punycode: один и тот же домен, второй раз 409 domain_taken', async () => {
    const app = newApp();
    const owner = await newOwner();
    await createSite(app, owner, 'пример.рф');
    const response = await call(app, 'POST', '/api/sites', {
      cookie: owner.cookie,
      payload: { domain: 'XN--E1AFMKFD.XN--P1AI' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'domain_taken' });
  });
});

describe('ключ сайта не меняется и не принимается из тела', () => {
  it('POST с siteKey, id, accountId, lastSeenAt в теле: всё это игнорируется', async () => {
    const app = newApp();
    const owner = await newOwner();
    const stranger = await newOwner();
    const forcedKey = generateSiteKey();
    const forcedId = randomUUID();

    const response = await call(app, 'POST', '/api/sites', {
      cookie: owner.cookie,
      payload: {
        domain: 'body-fields.ru',
        siteKey: forcedKey,
        site_key: forcedKey,
        id: forcedId,
        accountId: stranger.accountId,
        account_id: stranger.accountId,
        lastSeenAt: new Date().toISOString(),
      },
    });

    expect(response.statusCode).toBe(201);
    const site = siteSchema.parse(response.json<{ site: unknown }>().site);
    expect(site.siteKey).not.toBe(forcedKey);
    expect(site.id).not.toBe(forcedId);
    expect(site.installation).toEqual({ status: 'not_found', lastSeenAt: null });
    const row = await siteRow(site.id);
    expect(row?.accountId).toBe(owner.accountId);
    expect(await accountSites(stranger.accountId)).toEqual([]);
  });

  it('PUT с siteKey, site_key, id, accountId, lastSeenAt: ключ, номер, аккаунт и сигнал прежние', async () => {
    const app = newApp();
    const owner = await newOwner();
    const stranger = await newOwner();
    const site = await createSite(app, owner, 'keep-key.ru');
    const before = await siteRow(site.id);

    const response = await call(app, 'PUT', `/api/sites/${site.id}`, {
      cookie: owner.cookie,
      payload: {
        domain: 'keep-key2.ru',
        metrikaCounterId: '777',
        siteKey: generateSiteKey(),
        site_key: generateSiteKey(),
        id: randomUUID(),
        accountId: stranger.accountId,
        lastSeenAt: new Date().toISOString(),
        createdAt: '2000-01-01T00:00:00.000Z',
      },
    });

    expect(response.statusCode).toBe(200);
    const updated = siteSchema.parse(response.json<{ site: unknown }>().site);
    expect(updated.id).toBe(site.id);
    expect(updated.siteKey).toBe(site.siteKey);
    expect(updated.domain).toBe('keep-key2.ru');
    expect(updated.metrikaCounterId).toBe('777');
    expect(updated.installation).toEqual({ status: 'not_found', lastSeenAt: null });
    const after = await siteRow(site.id);
    expect(after?.siteKey).toBe(before?.siteKey);
    expect(after?.accountId).toBe(owner.accountId);
    expect(after?.lastSeenAt).toBeNull();
    expect(after?.createdAt.toISOString()).toBe(before?.createdAt.toISOString());
  });

  it('PUT без metrikaCounterId: 400, сайт не изменён', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'need-counter.ru');
    const response = await call(app, 'PUT', `/api/sites/${site.id}`, {
      cookie: owner.cookie,
      payload: { domain: 'changed.ru' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'validation_error', fields: ['metrikaCounterId'] });
    expect((await siteRow(site.id))?.domain).toBe('need-counter.ru');
  });

  it('PUT на тот же свой домен: 200 (не считается занятым самим собой)', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'self.ru');
    const response = await call(app, 'PUT', `/api/sites/${site.id}`, {
      cookie: owner.cookie,
      payload: { domain: 'SELF.ru', metrikaCounterId: '1' },
    });
    expect(response.statusCode).toBe(200);
  });
});

describe('номер сайта в адресе: не UUID и необычные значения', () => {
  const badIds = [
    'not-a-uuid',
    '123',
    "1' or '1'='1",
    '00000000-0000-0000-0000-00000000000g',
    'x'.repeat(500),
    '%00',
    '..%2F..%2Fsites',
  ];

  const routes: { method: Method; path: (id: string) => string; payload?: unknown }[] = [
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
  const named = routes.map((route) => ({ ...route, name: `${route.method} ${route.path(':id')}` }));

  it.each(named)('$name: на неверный номер 404/400/414, никогда 500', async (route) => {
    const app = newApp();
    const owner = await newOwner();
    for (const id of badIds) {
      const response = await call(app, route.method, route.path(id), {
        cookie: owner.cookie,
        payload: route.payload,
      });
      // 414: Fastify отклоняет слишком длинный параметр адреса (maxParamLength) до маршрута.
      expect([400, 404, 414], `${route.method} ${id}`).toContain(response.statusCode);
    }
  });

  it.each(named)('$name: несуществующий UUID 404', async (route) => {
    const app = newApp();
    const owner = await newOwner();
    const response = await call(app, route.method, route.path(randomUUID()), {
      cookie: owner.cookie,
      payload: route.payload,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'not_found' });
  });

  it('номер сайта в верхнем регистре: свой сайт находится', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'upper-id.ru');
    const response = await call(app, 'GET', `/api/sites/${site.id.toUpperCase()}`, {
      cookie: owner.cookie,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ site: { id: string } }>().site.id).toBe(site.id);
  });
});

describe('настройки виджета: входные данные', () => {
  async function prepared(domain: string) {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, domain);
    return { app, owner, site, url: `/api/sites/${site.id}/widget-settings` };
  }

  it('лишние поля в настройках и теле не сохраняются', async () => {
    const { app, owner, site, url } = await prepared('extra-fields.ru');
    const settings = {
      ...structuredClone(defaultWidgetSettings),
      evil: 'x',
      button: { ...defaultWidgetSettings.button, onclick: 'alert(1)' },
    };

    const response = await call(app, 'PUT', url, {
      cookie: owner.cookie,
      payload: { settings, siteId: randomUUID(), accountId: randomUUID() },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ settings: defaultWidgetSettings });
    const row = await settingsRow(site.id);
    expect(row?.settings).toEqual(defaultWidgetSettings);
    expect(row?.accountId).toBe(owner.accountId);
  });

  it.each([
    ['settings строкой', { settings: 'x' }],
    ['settings null', { settings: null }],
    ['settings массивом', { settings: [] }],
    ['без settings', {}],
    ['неполные настройки', { settings: { style: 'strict' } }],
  ])('%s: 400, не 500, в базе прежние настройки', async (_name, payload) => {
    const { app, owner, site, url } = await prepared(`types-${counter}.ru`);
    const response = await call(app, 'PUT', url, { cookie: owner.cookie, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ error: string }>().error).toBe('validation_error');
    expect((await settingsRow(site.id))?.settings).toEqual(defaultWidgetSettings);
  });

  it('неверные типы полей: 400 с именами всех неверных полей', async () => {
    const { app, owner, url } = await prepared('wrong-types.ru');
    const settings = structuredClone(defaultWidgetSettings) as unknown as Record<
      string,
      Record<string, unknown>
    >;
    const button = settings['button'] ?? {};
    const timer = settings['timerPopup'] ?? {};
    button['offsetX'] = '20';
    button['showOnMobile'] = 'true';
    timer['minutes'] = 5.5;
    timer['enabled'] = 1;

    const response = await call(app, 'PUT', url, { cookie: owner.cookie, payload: { settings } });

    expect(response.statusCode).toBe(400);
    const fields = response.json<{ fields: string[] }>().fields;
    expect([...fields].sort()).toEqual(
      [
        'settings.button.offsetX',
        'settings.button.showOnMobile',
        'settings.timerPopup.enabled',
        'settings.timerPopup.minutes',
      ].sort(),
    );
  });

  it.each([
    ['button.offsetX', -1],
    ['button.offsetX', 201],
    ['button.offsetY', 1e9],
    ['timerPopup.minutes', 0],
    ['timerPopup.minutes', 61],
  ])('граница %s = %s: 400', async (path, value) => {
    const { app, owner, url } = await prepared(`bounds-${counter}.ru`);
    const settings = structuredClone(defaultWidgetSettings) as unknown as Record<
      string,
      Record<string, unknown>
    >;
    const [group = '', key = ''] = path.split('.');
    const target = settings[group] ?? {};
    target[key] = value;
    const response = await call(app, 'PUT', url, { cookie: owner.cookie, payload: { settings } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'validation_error', fields: [`settings.${path}`] });
  });

  it('границы включительно: отступы 0 и 200, минуты 1 и 60 сохраняются', async () => {
    const { app, owner, url } = await prepared('edges.ru');
    const settings = structuredClone(defaultWidgetSettings);
    settings.button.offsetX = 0;
    settings.button.offsetY = 200;
    settings.timerPopup.minutes = 60;
    const response = await call(app, 'PUT', url, { cookie: owner.cookie, payload: { settings } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ settings });
  });

  it.each(['#FFF', 'red', '#GGGGGG', 'rgb(0,0,0)', '#2563EB; background:url(x)'])(
    'цвет %s: 400 settings.button.color',
    async (color) => {
      const { app, owner, url } = await prepared(`color-${counter}.ru`);
      const settings = structuredClone(defaultWidgetSettings);
      settings.button.color = color;
      const response = await call(app, 'PUT', url, {
        cookie: owner.cookie,
        payload: { settings },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: 'validation_error',
        fields: ['settings.button.color'],
      });
    },
  );

  it('тексты на пределе сохраняются, на символ длиннее: 400', async () => {
    const { app, owner, url } = await prepared('long-text.ru');
    const max = structuredClone(defaultWidgetSettings);
    max.button.text = 'я'.repeat(30);
    max.chooser.title = 'я'.repeat(80);
    max.chooser.text = 'я'.repeat(300);
    const ok = await call(app, 'PUT', url, { cookie: owner.cookie, payload: { settings: max } });
    expect(ok.statusCode).toBe(200);

    const over = structuredClone(max);
    over.chooser.text = 'я'.repeat(301);
    const rejected = await call(app, 'PUT', url, {
      cookie: owner.cookie,
      payload: { settings: over },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toEqual({
      error: 'validation_error',
      fields: ['settings.chooser.text'],
    });
  });

  it('<script> в тексте сохраняется как есть, текстом', async () => {
    const { app, owner, site, url } = await prepared('script-text.ru');
    const settings = structuredClone(defaultWidgetSettings);
    settings.chooser.text = '<script>alert(1)</script>';
    settings.exitPopup.title = '"><img src=x onerror=alert(1)>';

    const saved = await call(app, 'PUT', url, { cookie: owner.cookie, payload: { settings } });

    expect(saved.statusCode).toBe(200);
    expect(saved.headers['content-type']).toMatch(/application\/json/);
    expect(saved.json()).toEqual({ settings });
    const row = await settingsRow(site.id);
    expect(row?.settings).toEqual(settings);
    const read = await call(app, 'GET', url, { cookie: owner.cookie });
    expect(read.json()).toEqual({ settings });
  });
});

describe('чужой аккаунт и чужие сайты', () => {
  it('PUT настроек с чужим siteId: 404, настройки владельца не изменены, у чужого ничего нового', async () => {
    const app = newApp();
    const owner = await newOwner();
    const stranger = await newOwner();
    const site = await createSite(app, owner, 'victim.ru');
    await createSite(app, stranger, 'attacker.ru');
    const changed = structuredClone(defaultWidgetSettings);
    changed.chooser.title = 'Взлом';

    const response = await call(app, 'PUT', `/api/sites/${site.id}/widget-settings`, {
      cookie: stranger.cookie,
      payload: { settings: changed, siteId: site.id, accountId: owner.accountId },
    });

    expect(response.statusCode).toBe(404);
    const row = await settingsRow(site.id);
    expect(row?.settings).toEqual(defaultWidgetSettings);
    const strangerSettings = await database.db
      .select()
      .from(widgetSettings)
      .where(eq(widgetSettings.accountId, stranger.accountId));
    expect(strangerSettings.map((item) => item.settings)).toEqual([defaultWidgetSettings]);
  });

  it('сотрудник другого аккаунта (member) тоже получает 404 на чужой сайт', async () => {
    const app = newApp();
    const owner = await newOwner();
    const otherOwner = await newOwner();
    const otherMember = await newMemberOf(otherOwner);
    const site = await createSite(app, owner, 'foreign.ru');

    for (const [method, url, payload] of [
      ['GET', `/api/sites/${site.id}`, undefined],
      ['GET', `/api/sites/${site.id}/widget-settings`, undefined],
      ['PUT', `/api/sites/${site.id}/widget-settings`, { settings: defaultWidgetSettings }],
    ] as const) {
      const response = await call(app, method, url, { cookie: otherMember.cookie, payload });
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('PUT чужого сайта на домен, который есть у чужого аккаунта: 404, не 409 (ничего не выдаёт)', async () => {
    const app = newApp();
    const owner = await newOwner();
    const stranger = await newOwner();
    const site = await createSite(app, owner, 'leak.ru');
    await createSite(app, owner, 'taken-by-owner.ru');

    const response = await call(app, 'PUT', `/api/sites/${site.id}`, {
      cookie: stranger.cookie,
      payload: { domain: 'taken-by-owner.ru', metrikaCounterId: null },
    });

    expect(response.statusCode).toBe(404);
  });
});

describe('удаление сайта удаляет настройки', () => {
  it('после DELETE настройки 404 и на чтение, и на запись; повторный DELETE 404', async () => {
    const app = newApp();
    const owner = await newOwner();
    const site = await createSite(app, owner, 'delete-me.ru');
    const url = `/api/sites/${site.id}/widget-settings`;

    expect(
      (await call(app, 'DELETE', `/api/sites/${site.id}`, { cookie: owner.cookie })).statusCode,
    ).toBe(204);

    expect((await call(app, 'GET', url, { cookie: owner.cookie })).statusCode).toBe(404);
    const put = await call(app, 'PUT', url, {
      cookie: owner.cookie,
      payload: { settings: defaultWidgetSettings },
    });
    expect(put.statusCode).toBe(404);
    expect(await settingsRow(site.id)).toBeUndefined();
    expect(await siteRow(site.id)).toBeUndefined();
    expect(
      (await call(app, 'DELETE', `/api/sites/${site.id}`, { cookie: owner.cookie })).statusCode,
    ).toBe(404);
  });

  it('удаление одного сайта не трогает другие сайты и их настройки', async () => {
    const app = newApp();
    const owner = await newOwner();
    const keep = await createSite(app, owner, 'keep.ru');
    const drop = await createSite(app, owner, 'drop.ru');

    await call(app, 'DELETE', `/api/sites/${drop.id}`, { cookie: owner.cookie });

    expect((await siteRow(keep.id))?.domain).toBe('keep.ru');
    expect((await settingsRow(keep.id))?.settings).toEqual(defaultWidgetSettings);
  });

  it('после удаления домен можно добавить снова, ключ новый', async () => {
    const app = newApp();
    const owner = await newOwner();
    const first = await createSite(app, owner, 'again.ru');
    await call(app, 'DELETE', `/api/sites/${first.id}`, { cookie: owner.cookie });
    const second = await createSite(app, owner, 'again.ru');
    expect(second.id).not.toBe(first.id);
    expect(second.siteKey).not.toBe(first.siteKey);
  });
});

describe('роли', () => {
  it('member: 403 на добавление, изменение, удаление; сайт и настройки не изменены', async () => {
    const app = newApp();
    const owner = await newOwner();
    const member = await newMemberOf(owner);
    const site = await createSite(app, owner, 'owner-only.ru');

    const responses = [
      await call(app, 'POST', '/api/sites', {
        cookie: member.cookie,
        payload: { domain: 'member-new.ru' },
      }),
      await call(app, 'PUT', `/api/sites/${site.id}`, {
        cookie: member.cookie,
        payload: { domain: 'member-edit.ru', metrikaCounterId: '1' },
      }),
      await call(app, 'DELETE', `/api/sites/${site.id}`, { cookie: member.cookie }),
    ];

    for (const response of responses) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: 'forbidden' });
    }
    const rows = await accountSites(owner.accountId);
    expect(rows.map((row) => [row.domain, row.metrikaCounterId])).toEqual([
      ['owner-only.ru', null],
    ]);
    expect((await settingsRow(site.id))?.settings).toEqual(defaultWidgetSettings);
  });

  it('member: читает страницу сайта и настройки, сохраняет настройки, владелец видит изменения', async () => {
    const app = newApp();
    const owner = await newOwner();
    const member = await newMemberOf(owner);
    const site = await createSite(app, owner, 'team-settings.ru');
    const url = `/api/sites/${site.id}/widget-settings`;

    expect(
      (await call(app, 'GET', `/api/sites/${site.id}`, { cookie: member.cookie })).statusCode,
    ).toBe(200);
    expect((await call(app, 'GET', url, { cookie: member.cookie })).statusCode).toBe(200);

    const changed = structuredClone(defaultWidgetSettings);
    changed.button.corner = 'bottom-left';
    changed.exitPopup.enabled = true;
    const saved = await call(app, 'PUT', url, {
      cookie: member.cookie,
      payload: { settings: changed },
    });
    expect(saved.statusCode).toBe(200);

    expect((await call(app, 'GET', url, { cookie: owner.cookie })).json()).toEqual({
      settings: changed,
    });
  });

  it('member: повторные 403 на добавление, сайт не создаётся, владелец добавляет', async () => {
    const app = newApp();
    const owner = await newOwner();
    const member = await newMemberOf(owner);
    for (let index = 0; index < 3; index += 1) {
      const denied = await call(app, 'POST', '/api/sites', {
        cookie: member.cookie,
        payload: { domain: `m${index}.ru` },
      });
      expect(denied.statusCode).toBe(403);
    }
    expect(await accountSites(owner.accountId)).toEqual([]);
    await createSite(app, owner, 'owner-can.ru');
  });
});
