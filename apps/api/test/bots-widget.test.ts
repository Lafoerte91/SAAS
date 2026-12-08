import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { clientBotSchema, siteSchema, widgetPublicSettingsResponseSchema } from '@saas/shared';
import { botsApp, cabinetCall, newOwner } from './helpers/bots-app.ts';
import { fakeBotsRuntime, newBotToken } from './helpers/fake-platform.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024: настройки для скрипта виджета отдают мессенджеры сайта: активный бот,
// привязанный к сайту. Без бота список пустой (контракт TASK-022/023 не меняется).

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

async function messengersOf(app: FastifyInstance, siteKey: string, domain: string) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/widget/${siteKey}/settings`,
    headers: { origin: `https://${domain}` },
  });
  expect(response.statusCode).toBe(200);
  return widgetPublicSettingsResponseSchema.parse(response.json()).messengers;
}

describe('мессенджеры сайта в настройках виджета', () => {
  it('без бота пусто; с активным ботом имя бота; после отключения снова пусто', async () => {
    const runtime = fakeBotsRuntime();
    const app = botsApp(runtime);
    opened.push(app);
    const owner = await newOwner(database);
    const site = siteSchema.parse(
      (await cabinetCall(app, 'POST', '/api/sites', owner, { domain: 'widget-bots.ru' })).json<{
        site: unknown;
      }>().site,
    );
    expect(await messengersOf(app, site.siteKey, site.domain)).toEqual([]);

    const token = newBotToken(runtime.platforms.telegram, 'Widget_Shop_bot');
    const bot = clientBotSchema.parse(
      (await cabinetCall(app, 'POST', '/api/bots', owner, { token })).json<{ bot: unknown }>().bot,
    );
    expect(await messengersOf(app, site.siteKey, site.domain)).toEqual([]);

    await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [site.id] });
    expect(await messengersOf(app, site.siteKey, site.domain)).toEqual([
      { platform: 'telegram', username: 'Widget_Shop_bot' },
    ]);

    await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);
    expect(await messengersOf(app, site.siteKey, site.domain)).toEqual([]);
  });

  it('бот другого сайта того же аккаунта не попадает', async () => {
    const runtime = fakeBotsRuntime();
    const app = botsApp(runtime);
    opened.push(app);
    const owner = await newOwner(database);
    const create = async (domain: string) =>
      siteSchema.parse(
        (await cabinetCall(app, 'POST', '/api/sites', owner, { domain })).json<{ site: unknown }>()
          .site,
      );
    const linked = await create('linked-bots.ru');
    const plain = await create('plain-bots.ru');
    const bot = clientBotSchema.parse(
      (
        await cabinetCall(app, 'POST', '/api/bots', owner, {
          token: newBotToken(runtime.platforms.telegram),
        })
      ).json<{ bot: unknown }>().bot,
    );
    await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [linked.id] });

    expect(await messengersOf(app, plain.siteKey, plain.domain)).toEqual([]);
    expect(await messengersOf(app, linked.siteKey, linked.domain)).toHaveLength(1);
  });
});
