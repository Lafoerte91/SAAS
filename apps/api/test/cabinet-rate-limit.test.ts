import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import type { RateLimit } from '../src/modules/auth/rate-limiter.ts';
import { defaultCabinetLimit } from '../src/modules/auth/session-rate-limit.ts';
import { CABINET, cabinetCall, newOwner } from './helpers/bots-app.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-027 (TASK-021, TASK-025): общий предел частоты запросов кабинета на сессию,
// для изменяющих запросов и для GET.

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  database = await createProductTestDatabase();
});

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

function newApp(cabinetLimit?: RateLimit): FastifyInstance {
  const app = buildApp({
    cabinet: {
      url: CABINET,
      origins: [CABINET],
      serviceName: 'Тест',
      mailer: new MemoryMailer(),
      ...(cabinetLimit === undefined ? {} : { cabinetLimit }),
    },
  });
  opened.push(app);
  return app;
}

const MINUTE = 60_000;

describe('предел запросов кабинета на сессию', () => {
  it('GET и изменяющие запросы считаются вместе, сверх предела 429 too_many_requests', async () => {
    const app = newApp({ limit: 3, windowMs: MINUTE });
    const owner = await newOwner(database);

    const list = await cabinetCall(app, 'GET', '/api/sites', owner);
    const created = await cabinetCall(app, 'POST', '/api/sites', owner, { domain: 'rl27.ru' });
    const again = await cabinetCall(app, 'GET', '/api/sites', owner);
    const over = await cabinetCall(app, 'GET', '/api/sites', owner);
    const overPost = await cabinetCall(app, 'POST', '/api/sites', owner, { domain: 'rl28.ru' });

    expect([list, created, again].map((response) => response.statusCode)).toEqual([200, 201, 200]);
    expect(over.statusCode).toBe(429);
    expect(over.json()).toEqual({ error: 'too_many_requests' });
    expect(overPost.statusCode).toBe(429);
  });

  it('предел у каждой сессии свой: другая сессия проходит', async () => {
    const app = newApp({ limit: 1, windowMs: MINUTE });
    const first = await newOwner(database);
    const second = await newOwner(database);

    expect((await cabinetCall(app, 'GET', '/api/sites', first)).statusCode).toBe(200);
    expect((await cabinetCall(app, 'GET', '/api/sites', first)).statusCode).toBe(429);
    expect((await cabinetCall(app, 'GET', '/api/sites', second)).statusCode).toBe(200);
  });

  it('после окна снова пускает', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T09:00:00Z'));
    const app = newApp({ limit: 1, windowMs: MINUTE });
    const owner = await newOwner(database);

    const first = await cabinetCall(app, 'GET', '/api/sites', owner);
    const second = await cabinetCall(app, 'GET', '/api/sites', owner);
    vi.setSystemTime(new Date('2026-12-08T09:01:00Z'));
    const after = await cabinetCall(app, 'GET', '/api/sites', owner);

    expect([first, second, after].map((response) => response.statusCode)).toEqual([200, 429, 200]);
  });

  it('сверх предела: «кто я» и выход работают, чтобы кабинет не уводил на вход', async () => {
    const app = newApp({ limit: 1, windowMs: MINUTE });
    const owner = await newOwner(database);
    await cabinetCall(app, 'GET', '/api/sites', owner);
    expect((await cabinetCall(app, 'GET', '/api/sites', owner)).statusCode).toBe(429);

    const me = await cabinetCall(app, 'GET', '/api/me', owner);
    const logout = await cabinetCall(app, 'POST', '/api/auth/logout', owner);

    expect(me.statusCode).toBe(200);
    expect(logout.statusCode).toBe(200);
  });

  it('запросы без cookie сессии этим пределом не считаются (у входа свои пределы)', async () => {
    const app = newApp({ limit: 1, windowMs: MINUTE });

    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await app.inject({ method: 'GET', url: '/api/sites' })).statusCode);
    }

    expect(codes).toEqual([401, 401, 401]);
  });

  it('предел по умолчанию с запасом: опрос чата раз в 5 с в 10 вкладках и работа рядом', () => {
    // Вкладка чата: опрос раз в 5 с, это 12 запросов в минуту. 10 вкладок: 120 в минуту.
    const pollingTabs = 10 * (MINUTE / 5000);

    expect(defaultCabinetLimit.windowMs).toBe(MINUTE);
    expect(defaultCabinetLimit.limit).toBeGreaterThanOrEqual(pollingTabs * 4);
  });
});
