import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  clientBotSchema,
  siteSchema,
  widgetPublicSettingsResponseSchema,
  type ClientBot,
  type Site,
} from '@saas/shared';
import { botsApp, cabinetCall, newOwner, type Person } from './helpers/bots-app.ts';
import { fakeBotsRuntime, newBotToken, type FakeBotsRuntime } from './helpers/fake-platform.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024, tester: мессенджеры сайта в настройках виджета. Активный привязанный бот:
// имя бота; отключённый, удалённый, отвязанный, чужой: пусто.

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];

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

type World = { app: FastifyInstance; runtime: FakeBotsRuntime; owner: Person; site: Site };

let counter = 0;

async function world(): Promise<World> {
  const runtime = fakeBotsRuntime();
  const app = botsApp(runtime);
  opened.push(app);
  const owner = await newOwner(database);
  counter += 1;
  const site = siteSchema.parse(
    (await cabinetCall(app, 'POST', '/api/sites', owner, { domain: `wt24-${counter}.ru` })).json<{
      site: unknown;
    }>().site,
  );
  return { app, runtime, owner, site };
}

async function connect(w: World, person: Person, username?: string): Promise<ClientBot> {
  const token = newBotToken(w.runtime.platforms.telegram, username);
  const response = await cabinetCall(w.app, 'POST', '/api/bots', person, { token });
  expect(response.statusCode).toBe(201);
  return clientBotSchema.parse(response.json<{ bot: unknown }>().bot);
}

async function link(w: World, person: Person, botId: string, siteIds: string[]) {
  const response = await cabinetCall(w.app, 'PUT', `/api/bots/${botId}/sites`, person, {
    siteIds,
  });
  return response.statusCode;
}

async function messengers(w: World, site: Site = w.site) {
  const response = await w.app.inject({
    method: 'GET',
    url: `/api/widget/${site.siteKey}/settings`,
    headers: { origin: `https://${site.domain}` },
  });
  expect(response.statusCode).toBe(200);
  return widgetPublicSettingsResponseSchema.parse(response.json()).messengers;
}

describe('настройки виджета: мессенджеры', () => {
  it('активный привязанный бот: platform telegram и username, без лишних полей', async () => {
    const w = await world();
    const bot = await connect(w, w.owner, 'Exact_Name_bot');
    await link(w, w.owner, bot.id, [w.site.id]);

    const response = await w.app.inject({
      method: 'GET',
      url: `/api/widget/${w.site.siteKey}/settings`,
      headers: { origin: `https://${w.site.domain}` },
    });

    expect(response.json<{ messengers: unknown }>().messengers).toEqual([
      { platform: 'telegram', username: 'Exact_Name_bot' },
    ]);
    expect(response.body).not.toContain(bot.id);
    expect(response.body).not.toContain('welcome');
    expect(response.body).not.toContain('token');
  });

  it('удалённый бот: пусто', async () => {
    const w = await world();
    const bot = await connect(w, w.owner);
    await link(w, w.owner, bot.id, [w.site.id]);
    expect(await messengers(w)).toHaveLength(1);

    await cabinetCall(w.app, 'DELETE', `/api/bots/${bot.id}`, w.owner);

    expect(await messengers(w)).toEqual([]);
  });

  it('бот отвязан от сайта: пусто', async () => {
    const w = await world();
    const bot = await connect(w, w.owner);
    await link(w, w.owner, bot.id, [w.site.id]);

    await link(w, w.owner, bot.id, []);

    expect(await messengers(w)).toEqual([]);
  });

  it('бот подключён, но сайт не привязан: пусто', async () => {
    const w = await world();
    await connect(w, w.owner);

    expect(await messengers(w)).toEqual([]);
  });

  it('отключённый и снова подключённый бот: имя возвращается', async () => {
    const w = await world();
    const token = newBotToken(w.runtime.platforms.telegram, 'Back_Again_bot');
    const bot = clientBotSchema.parse(
      (await cabinetCall(w.app, 'POST', '/api/bots', w.owner, { token })).json<{ bot: unknown }>()
        .bot,
    );
    await link(w, w.owner, bot.id, [w.site.id]);
    await cabinetCall(w.app, 'POST', `/api/bots/${bot.id}/disconnect`, w.owner);
    expect(await messengers(w)).toEqual([]);

    await cabinetCall(w.app, 'POST', '/api/bots', w.owner, { token });

    expect(await messengers(w)).toEqual([{ platform: 'telegram', username: 'Back_Again_bot' }]);
  });

  it('сайт перешёл к другому боту: в виджете только новый бот', async () => {
    const w = await world();
    const first = await connect(w, w.owner, 'First_One_bot');
    const second = await connect(w, w.owner, 'Second_One_bot');
    await link(w, w.owner, first.id, [w.site.id]);

    await link(w, w.owner, second.id, [w.site.id]);

    expect(await messengers(w)).toEqual([{ platform: 'telegram', username: 'Second_One_bot' }]);
  });

  it('бот другого аккаунта не может появиться на чужом сайте', async () => {
    const w = await world();
    const stranger = await newOwner(database);
    const foreign = await connect(w, stranger, 'Foreign_Shop_bot');

    expect(await link(w, stranger, foreign.id, [w.site.id])).toBe(404);
    expect(await messengers(w)).toEqual([]);
  });

  it('ботов нет совсем (боты выключены на сервере): пусто, контракт TASK-022 не ломается', async () => {
    const app = botsApp(undefined);
    opened.push(app);
    const owner = await newOwner(database);
    counter += 1;
    const site = siteSchema.parse(
      (
        await cabinetCall(app, 'POST', '/api/sites', owner, { domain: `wt24-off-${counter}.ru` })
      ).json<{ site: unknown }>().site,
    );

    const response = await app.inject({
      method: 'GET',
      url: `/api/widget/${site.siteKey}/settings`,
      headers: { origin: `https://${site.domain}` },
    });

    expect(response.statusCode).toBe(200);
    expect(widgetPublicSettingsResponseSchema.parse(response.json()).messengers).toEqual([]);
  });
});
