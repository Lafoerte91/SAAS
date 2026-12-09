import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { siteSchema } from '@saas/shared';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { CABINET, cabinetCall, newOwner } from './helpers/bots-app.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';
import { productionEnv } from './helpers/production-env.ts';

// tester, TASK-026: TRUST_PROXY на боевом. Адрес прокси Caddy 172.31.240.10 (compose).
// IP клиента берётся из X-Forwarded-For только у запроса от этого адреса; от любого другого
// адреса заголовок игнорируется, и предел частоты считает настоящий адрес соединения.
// Предел проверяется на настройках виджета (предел по IP), база PGlite.

const PROXY = '172.31.240.10';
const MINUTE = 60_000;

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];
let domainCounter = 0;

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

// Приложение с TRUST_PROXY из боевых настроек и пределом 2 запроса настроек виджета с IP.
function proxiedApp(): FastifyInstance {
  const config = loadConfig(productionEnv);
  const app = buildApp({
    trustProxy: config.trustProxy,
    cabinet: {
      url: CABINET,
      origins: [CABINET],
      serviceName: 'Тест',
      mailer: new MemoryMailer(),
      widgetLimits: { byIp: { limit: 2, windowMs: MINUTE } },
    },
  });
  opened.push(app);
  return app;
}

async function newSite(app: FastifyInstance): Promise<{ siteKey: string; origin: string }> {
  domainCounter += 1;
  const domain = `t26p${domainCounter}.ru`;
  const owner = await newOwner(database);
  const response = await cabinetCall(app, 'POST', '/api/sites', owner, { domain });
  expect(response.statusCode).toBe(201);
  const site = siteSchema.parse(response.json<{ site: unknown }>().site);
  return { siteKey: site.siteKey, origin: `https://${domain}` };
}

function settings(
  app: FastifyInstance,
  site: { siteKey: string; origin: string },
  remoteAddress: string,
  forwardedFor?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'GET',
    url: `/api/widget/${site.siteKey}/settings`,
    remoteAddress,
    headers: {
      origin: site.origin,
      ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }),
    },
  });
}

describe('tester-task-026: IP клиента за прокси', () => {
  function ipApp(): FastifyInstance {
    const app = buildApp({ trustProxy: loadConfig(productionEnv).trustProxy });
    opened.push(app);
    app.get('/ip', async (request) => ({ ip: request.ip }));
    return app;
  }

  async function ipOf(remoteAddress: string, forwardedFor?: string): Promise<string> {
    const response = await ipApp().inject({
      method: 'GET',
      url: '/ip',
      remoteAddress,
      ...(forwardedFor === undefined ? {} : { headers: { 'x-forwarded-for': forwardedFor } }),
    });
    return response.json<{ ip: string }>().ip;
  }

  it('запрос от прокси Caddy: IP из X-Forwarded-For', async () => {
    expect(await ipOf(PROXY, '198.51.100.20')).toBe('198.51.100.20');
  });

  it('запрос от прокси без заголовка: адрес прокси', async () => {
    expect(await ipOf(PROXY)).toBe(PROXY);
  });

  it('клиент подделал заголовок, прокси дописал настоящий адрес: берётся последний (настоящий)', async () => {
    expect(await ipOf(PROXY, '1.1.1.1, 198.51.100.21')).toBe('198.51.100.21');
  });

  it.each(['172.31.240.11', '172.31.240.1', '10.0.0.1', '127.0.0.1', '::1'])(
    'запрос от недоверенного адреса %s: заголовок игнорируется',
    async (remote) => {
      expect(await ipOf(remote, '198.51.100.22')).toBe(remote);
    },
  );

  it('адрес прокси в записи IPv6 (::ffff:172.31.240.10): тоже доверенный', async () => {
    expect(await ipOf(`::ffff:${PROXY}`, '198.51.100.23')).toBe('198.51.100.23');
  });
});

describe('tester-task-026: пределы частоты считают настоящий адрес', () => {
  it('через прокси: разные посетители не делят предел (каждый свой IP)', async () => {
    const app = proxiedApp();
    const site = await newSite(app);

    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      codes.push((await settings(app, site, PROXY, `198.51.100.${i + 1}`)).statusCode);
    }

    expect(codes).toEqual([200, 200, 200, 200, 200, 200]);
  });

  it('через прокси: один посетитель упирается в свой предел, другой проходит', async () => {
    const app = proxiedApp();
    const site = await newSite(app);

    const same = [
      (await settings(app, site, PROXY, '203.0.113.50')).statusCode,
      (await settings(app, site, PROXY, '203.0.113.50')).statusCode,
      (await settings(app, site, PROXY, '203.0.113.50')).statusCode,
    ];
    const other = (await settings(app, site, PROXY, '203.0.113.51')).statusCode;

    expect(same).toEqual([200, 200, 429]);
    expect(other).toBe(200);
  });

  it('не от прокси: смена X-Forwarded-For не обходит предел, считается адрес соединения', async () => {
    const app = proxiedApp();
    const site = await newSite(app);

    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await settings(app, site, '203.0.113.60', `198.51.100.${100 + i}`)).statusCode);
    }

    expect(codes).toEqual([200, 200, 429]);
  });

  it('не от прокси: подставленный в заголовок адрес исчерпавшего предел не блокирует его', async () => {
    const app = proxiedApp();
    const site = await newSite(app);
    // Настоящий посетитель через прокси.
    expect((await settings(app, site, PROXY, '203.0.113.70')).statusCode).toBe(200);

    // Злоумышленник напрямую, подставляя адрес посетителя: расходует только свой предел.
    for (let i = 0; i < 3; i += 1) {
      await settings(app, site, '203.0.113.71', '203.0.113.70');
    }

    expect((await settings(app, site, PROXY, '203.0.113.70')).statusCode).toBe(200);
  });
});
