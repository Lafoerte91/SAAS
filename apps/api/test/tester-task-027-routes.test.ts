import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq, inArray, sql } from 'drizzle-orm';
import { chatMessageResponseSchema, siteSchema, type Site } from '@saas/shared';
import { buildApp } from '../src/app.ts';
import type { ApiSettings } from '../src/api.ts';
import { runCleanup } from '../src/cleanup.ts';
import {
  clientBots,
  conversations,
  conversationVisits,
  messages,
  platformUpdates,
  visits,
  withoutAccount,
} from '../src/db/index.ts';
import { MemoryMailer } from '../src/modules/auth/mailer.ts';
import { insertSession } from '../src/modules/auth/sessions.ts';
import { REPLY_MESSAGES_QUEUE } from '../src/queue.ts';
import { botsApp, CABINET, cabinetCall, newOwner, type Person } from './helpers/bots-app.ts';
import { chatSetup, deliver, newVisit, type ChatSetup } from './helpers/chat-fixtures.ts';
import { fakeBotsRuntime, newBotToken } from './helpers/fake-platform.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// tester TASK-027: пределы частоты (виджет, кабинет, вебхук, ответы) и удаление сайта и бота
// рядом с новыми правами на удаление. Telegram заменён заглушкой, очередь в памяти.

let database: ProductTestDatabase;
let opened: FastifyInstance[] = [];

beforeAll(async () => {
  database = await createProductTestDatabase();
}, 120_000);

afterAll(async () => {
  await database.close();
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(opened.map((app) => app.close()));
  opened = [];
});

const MINUTE = 60_000;

function track(app: FastifyInstance): FastifyInstance {
  opened.push(app);
  return app;
}

// ---------- виджет ----------

function widgetApp(widgetLimits: NonNullable<ApiSettings['widgetLimits']>): FastifyInstance {
  return track(
    buildApp({
      cabinet: {
        url: CABINET,
        origins: [CABINET],
        serviceName: 'Тест',
        mailer: new MemoryMailer(),
        widgetLimits,
      },
    }),
  );
}

let domainCounter = 0;
async function newSite(app: FastifyInstance): Promise<{ site: Site; origin: string }> {
  domainCounter += 1;
  const domain = `t27w${domainCounter}.ru`;
  const owner = await newOwner(database);
  const response = await cabinetCall(app, 'POST', '/api/sites', owner, { domain });
  expect(response.statusCode).toBe(201);
  return {
    site: siteSchema.parse(response.json<{ site: unknown }>().site),
    origin: `https://${domain}`,
  };
}

type Route = 'settings' | 'load' | 'events' | 'visits';

const widgetBody: Record<Route, unknown> = {
  settings: undefined,
  load: undefined,
  events: { type: 'open' },
  visits: {
    platform: 'telegram',
    clientId: '1712345678901234567',
    utmSource: 'yandex',
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    yclid: null,
    referrer: null,
    landingUrl: 'https://site.ru/',
    pageUrl: 'https://site.ru/catalog',
  },
};

function widgetCall(
  app: FastifyInstance,
  route: Route,
  siteKey: string,
  origin: string,
  ip: string,
): Promise<LightMyRequestResponse> {
  const body = widgetBody[route];
  return app.inject({
    method: route === 'settings' ? 'GET' : 'POST',
    url: `/api/widget/${siteKey}/${route}`,
    headers: {
      origin,
      ...(body === undefined ? {} : { 'content-type': 'text/plain;charset=UTF-8' }),
    },
    remoteAddress: ip,
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

describe('виджет: предел сайта и настройки', () => {
  it('настройки не расходуют предел сайта: 50 чтений, затем запись проходит', async () => {
    const app = widgetApp({ bySiteKey: { limit: 1, windowMs: MINUTE } });
    const { site, origin } = await newSite(app);

    const codes: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      codes.push(
        (await widgetCall(app, 'settings', site.siteKey, origin, `10.27.${i}.1`)).statusCode,
      );
    }
    const load = await widgetCall(app, 'load', site.siteKey, origin, '10.28.0.1');

    expect(new Set(codes)).toEqual(new Set([200]));
    expect(load.statusCode).toBe(204);
  });

  it('предел сайта исчерпан записями: настройки с любых IP по-прежнему 200', async () => {
    const app = widgetApp({ bySiteKey: { limit: 2, windowMs: MINUTE } });
    const { site, origin } = await newSite(app);
    await widgetCall(app, 'load', site.siteKey, origin, '10.29.0.1');
    await widgetCall(app, 'events', site.siteKey, origin, '10.29.0.2');
    expect((await widgetCall(app, 'load', site.siteKey, origin, '10.29.0.3')).statusCode).toBe(429);

    const codes: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      codes.push(
        (await widgetCall(app, 'settings', site.siteKey, origin, `10.30.${i}.1`)).statusCode,
      );
    }

    expect(codes).toEqual([200, 200, 200, 200, 200]);
  });

  it.each([
    ['load', 204],
    ['events', 204],
    ['visits', 201],
  ] as const)('%s ограничен пределом сайта: с разных IP сверх предела 429', async (route, ok) => {
    const app = widgetApp({ bySiteKey: { limit: 2, windowMs: MINUTE } });
    const { site, origin } = await newSite(app);

    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await widgetCall(app, route, site.siteKey, origin, `10.31.${i}.1`)).statusCode);
    }

    expect(codes).toEqual([ok, ok, 429]);
  });

  it('load, events и visits расходуют один общий предел сайта', async () => {
    const app = widgetApp({ bySiteKey: { limit: 3, windowMs: MINUTE } });
    const { site, origin } = await newSite(app);

    const codes = [
      (await widgetCall(app, 'load', site.siteKey, origin, '10.32.0.1')).statusCode,
      (await widgetCall(app, 'events', site.siteKey, origin, '10.32.0.2')).statusCode,
      (await widgetCall(app, 'visits', site.siteKey, origin, '10.32.0.3')).statusCode,
      (await widgetCall(app, 'events', site.siteKey, origin, '10.32.0.4')).statusCode,
    ];

    expect(codes).toEqual([204, 204, 201, 429]);
  });

  it('настройки ограничены пределом по IP; другой IP проходит', async () => {
    const app = widgetApp({
      byIp: { limit: 2, windowMs: MINUTE },
      bySiteKey: { limit: 1_000_000, windowMs: MINUTE },
    });
    const { site, origin } = await newSite(app);

    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await widgetCall(app, 'settings', site.siteKey, origin, '10.33.0.1')).statusCode);
    }
    const other = await widgetCall(app, 'settings', site.siteKey, origin, '10.33.0.2');

    expect(codes).toEqual([200, 200, 429]);
    expect(other.statusCode).toBe(200);
  });
});

// ---------- кабинет ----------

describe('кабинет: общий предел на сессию (по умолчанию 600 в минуту)', () => {
  it('600-й запрос проходит, 601-й — 429; «кто я» и выход вне предела', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T09:00:00Z'));
    const app = track(botsApp(undefined));
    const owner = await newOwner(database);

    const codes: number[] = [];
    for (let i = 0; i < 601; i += 1) {
      codes.push((await cabinetCall(app, 'GET', '/api/sites', owner)).statusCode);
    }
    const me = await cabinetCall(app, 'GET', '/api/me', owner);

    expect(codes.slice(0, 600).every((code) => code === 200)).toBe(true);
    expect(codes[600]).toBe(429);
    expect(me.statusCode).toBe(200);
    // Изменяющий запрос тоже упирается в тот же предел.
    expect(
      (await cabinetCall(app, 'POST', '/api/sites', owner, { domain: 'x27.ru' })).statusCode,
    ).toBe(429);
    // Окно прошло: снова пускает.
    vi.setSystemTime(new Date('2026-12-08T09:01:00Z'));
    expect((await cabinetCall(app, 'GET', '/api/sites', owner)).statusCode).toBe(200);
    expect((await cabinetCall(app, 'POST', '/api/auth/logout', owner)).statusCode).toBe(200);
  }, 300_000);

  it('за миллисекунду до конца окна ещё 429, в момент конца окна — 200', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
    const app = track(
      buildApp({
        cabinet: {
          url: CABINET,
          origins: [CABINET],
          serviceName: 'Тест',
          mailer: new MemoryMailer(),
          cabinetLimit: { limit: 1, windowMs: MINUTE },
        },
      }),
    );
    const owner = await newOwner(database);
    await cabinetCall(app, 'GET', '/api/sites', owner);

    vi.setSystemTime(new Date('2026-12-08T10:00:59.999Z'));
    const before = await cabinetCall(app, 'GET', '/api/sites', owner);
    vi.setSystemTime(new Date('2026-12-08T10:01:00Z'));
    const after = await cabinetCall(app, 'GET', '/api/sites', owner);

    expect([before.statusCode, after.statusCode]).toEqual([429, 200]);
  });

  it('разные сессии одного пользователя и одного аккаунта считаются раздельно', async () => {
    const app = track(
      buildApp({
        cabinet: {
          url: CABINET,
          origins: [CABINET],
          serviceName: 'Тест',
          mailer: new MemoryMailer(),
          cabinetLimit: { limit: 2, windowMs: MINUTE },
        },
      }),
    );
    const first = await newOwner(database);
    // Второе устройство того же человека: новая сессия.
    const secondId = await withoutAccount((tx) => insertSession(tx, first.userId, first.accountId));
    const second: Person = { ...first, cookie: `__Host-session=${secondId}` };

    const firstCodes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      firstCodes.push((await cabinetCall(app, 'GET', '/api/sites', first)).statusCode);
    }
    const secondCode = (await cabinetCall(app, 'GET', '/api/sites', second)).statusCode;

    expect(firstCodes).toEqual([200, 200, 429]);
    expect(secondCode).toBe(200);
  });

  it('запросы без cookie и с негодной cookie не считаются: сессия потом проходит', async () => {
    const app = track(
      buildApp({
        cabinet: {
          url: CABINET,
          origins: [CABINET],
          serviceName: 'Тест',
          mailer: new MemoryMailer(),
          cabinetLimit: { limit: 1, windowMs: MINUTE },
        },
      }),
    );
    const owner = await newOwner(database);

    const anonymous: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      anonymous.push((await app.inject({ method: 'GET', url: '/api/sites' })).statusCode);
      anonymous.push(
        (
          await app.inject({
            method: 'GET',
            url: '/api/sites',
            headers: { cookie: '__Host-session=не-сессия' },
          })
        ).statusCode,
      );
    }
    const real = await cabinetCall(app, 'GET', '/api/sites', owner);

    expect(new Set(anonymous)).toEqual(new Set([401]));
    expect(real.statusCode).toBe(200);
  });
});

// ---------- вебхук ----------

const BODY_LIMIT = 256 * 1024;

// Событие Telegram ровно заданного размера в байтах (ASCII).
function updateOfSize(updateId: number, size: number): string {
  const head = `{"update_id":${updateId},"pad":"`;
  const tail = '"}';
  return head + 'x'.repeat(size - head.length - tail.length) + tail;
}

async function webhookBot(limits: Parameters<typeof fakeBotsRuntime>[0] = {}) {
  const runtime = fakeBotsRuntime(limits);
  const app = track(botsApp(runtime));
  const owner = await newOwner(database);
  const token = newBotToken(runtime.platforms.telegram);
  const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
  expect(response.statusCode).toBe(201);
  const botId = response.json<{ bot: { id: string } }>().bot.id;
  const secret = runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
  const post = (
    payload: string,
    options: { secret?: string | null; contentType?: string; ip?: string } = {},
  ) => {
    const headers: Record<string, string> = {
      'content-type': options.contentType ?? 'application/json',
    };
    const used = options.secret === undefined ? secret : options.secret;
    if (used !== null) {
      headers['x-telegram-bot-api-secret-token'] = used;
    }
    return app.inject({
      method: 'POST',
      url: `/api/webhooks/telegram/${botId}`,
      headers,
      payload,
      remoteAddress: options.ip ?? '149.154.167.1',
    });
  };
  const saved = async () =>
    (
      await database.db
        .select({ updateId: platformUpdates.updateId })
        .from(platformUpdates)
        .where(eq(platformUpdates.botId, botId))
    ).map((row) => row.updateId);
  return { runtime, app, botId, secret, post, saved };
}

describe('вебхук: размер тела text/plain', () => {
  it('text/plain ровно 256 КБ принимается и записывается', async () => {
    const w = await webhookBot();
    const body = updateOfSize(901, BODY_LIMIT);
    expect(Buffer.byteLength(body)).toBe(BODY_LIMIT);

    const response = await w.post(body, { contentType: 'text/plain' });

    expect(response.statusCode).toBe(200);
    expect(await w.saved()).toEqual([901]);
  });

  it('text/plain на байт больше 256 КБ: 413, ничего не записано', async () => {
    const w = await webhookBot();

    const response = await w.post(updateOfSize(902, BODY_LIMIT + 1), { contentType: 'text/plain' });

    expect(response.statusCode).toBe(413);
    expect(await w.saved()).toEqual([]);
  });

  it('text/plain с charset и больше 256 КБ: тоже 413', async () => {
    const w = await webhookBot();

    const response = await w.post(updateOfSize(903, BODY_LIMIT + 1), {
      contentType: 'text/plain; charset=utf-8',
    });

    expect(response.statusCode).toBe(413);
    expect(await w.saved()).toEqual([]);
  });

  it('JSON ровно 256 КБ принимается, на байт больше — 413', async () => {
    const w = await webhookBot();

    const exact = await w.post(updateOfSize(904, BODY_LIMIT));
    const over = await w.post(updateOfSize(905, BODY_LIMIT + 1));

    expect([exact.statusCode, over.statusCode]).toEqual([200, 413]);
    expect(await w.saved()).toEqual([904]);
  });

  it('другой тип тела: 415, ничего не записано', async () => {
    const w = await webhookBot();

    const response = await w.post(updateOfSize(906, 100), {
      contentType: 'application/octet-stream',
    });

    expect(response.statusCode).toBe(415);
    expect(await w.saved()).toEqual([]);
  });
});

describe('вебхук: пределы частоты', () => {
  it('предел по IP действует до секрета: неверный секрет его расходует, верный потом 429', async () => {
    const w = await webhookBot({ webhookByIp: { limit: 2, windowMs: MINUTE } });

    const wrong = await w.post(updateOfSize(1, 100), { secret: 'wrong-secret' });
    const missing = await w.post(updateOfSize(2, 100), { secret: null });
    const real = await w.post(updateOfSize(3, 100));
    const otherIp = await w.post(updateOfSize(4, 100), { ip: '149.154.167.2' });

    expect([wrong.statusCode, missing.statusCode, real.statusCode]).toEqual([401, 401, 429]);
    expect(otherIp.statusCode).toBe(200);
    expect(await w.saved()).toEqual([4]);
  });

  it('предел по IP считает и запросы к несуществующему боту', async () => {
    const w = await webhookBot({ webhookByIp: { limit: 1, windowMs: MINUTE } });

    const unknown = await w.app.inject({
      method: 'POST',
      url: '/api/webhooks/telegram/99999999-9999-4999-8999-999999999999',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'x' },
      payload: updateOfSize(1, 100),
      remoteAddress: '149.154.167.9',
    });
    const real = await w.post(updateOfSize(2, 100), { ip: '149.154.167.9' });

    expect([unknown.statusCode, real.statusCode]).toEqual([401, 429]);
  });

  it('предел бота: 50 запросов с неверным секретом с разных IP не мешают настоящим событиям', async () => {
    const w = await webhookBot({ webhookByBot: { limit: 2, windowMs: MINUTE } });

    const wrong: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      wrong.push(
        (await w.post(updateOfSize(100 + i, 100), { secret: 'bad', ip: `10.40.${i}.1` }))
          .statusCode,
      );
    }
    const real = [
      (await w.post(updateOfSize(1, 100))).statusCode,
      (await w.post(updateOfSize(2, 100))).statusCode,
      (await w.post(updateOfSize(3, 100))).statusCode,
    ];

    expect(new Set(wrong)).toEqual(new Set([401]));
    expect(real).toEqual([200, 200, 429]);
    expect((await w.saved()).sort()).toEqual([1, 2]);
  });
});

// ---------- ответы ----------

let keyCounter = 0;
function newKey(): string {
  keyCounter += 1;
  return `t27key${String(keyCounter).padStart(12, '0')}`;
}

async function chatWithQuestion(): Promise<{ s: ChatSetup; chatId: string }> {
  const s = await chatSetup(opened, database);
  await deliver(s, { text: 'вопрос' });
  const list = await cabinetCall(s.app, 'GET', '/api/chats', s.owner);
  const chatId = list.json<{ chats: { id: string }[] }>().chats[0]?.id ?? '';
  return { s, chatId };
}

function reply(s: ChatSetup, chatId: string, clientKey: string, text = 'Ответ') {
  return cabinetCall(s.app, 'POST', `/api/chats/${chatId}/messages`, s.owner, { text, clientKey });
}

const replyJobs = (s: ChatSetup) =>
  s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE).length;

describe('ответы: повтор clientKey и предел (по умолчанию 60 в минуту)', () => {
  it('повтор ключа 61-м запросом в минуту: 200 с прежним сообщением; новый ключ: 429', async () => {
    const { s, chatId } = await chatWithQuestion();
    const firstKey = newKey();
    const first = await reply(s, chatId, firstKey);
    expect(first.statusCode).toBe(201);
    for (let i = 0; i < 59; i += 1) {
      expect((await reply(s, chatId, newKey())).statusCode).toBe(201);
    }

    const repeat = await reply(s, chatId, firstKey);
    const fresh = await reply(s, chatId, newKey());
    const repeatAgain = await reply(s, chatId, firstKey, 'другой текст с тем же ключом');

    expect(repeat.statusCode).toBe(200);
    const original = chatMessageResponseSchema.parse(first.json()).message;
    expect(chatMessageResponseSchema.parse(repeat.json()).message).toMatchObject({
      id: original.id,
      text: 'Ответ',
    });
    expect(fresh.statusCode).toBe(429);
    expect(repeatAgain.statusCode).toBe(200);
    expect(chatMessageResponseSchema.parse(repeatAgain.json()).message.text).toBe('Ответ');
    expect(replyJobs(s)).toBe(60);
  }, 300_000);

  it('бот отключён и предел исчерпан: повтор ключа 200, новый ключ 409 или 429, новых сообщений нет', async () => {
    const { s, chatId } = await chatWithQuestion();
    const key = newKey();
    const first = await reply(s, chatId, key);
    expect(first.statusCode).toBe(201);
    await database.db
      .update(clientBots)
      .set({ status: 'disconnected' })
      .where(eq(clientBots.id, s.bot.id));

    const repeat = await reply(s, chatId, key);
    const fresh = await reply(s, chatId, newKey());

    expect(repeat.statusCode).toBe(200);
    expect(chatMessageResponseSchema.parse(repeat.json()).message.id).toBe(
      chatMessageResponseSchema.parse(first.json()).message.id,
    );
    expect(fresh.statusCode).toBe(409);
    expect(fresh.json()).toEqual({ error: 'bot_disconnected' });
    const outgoing = await database.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.conversationId, chatId));
    // Входящий вопрос и один ответ.
    expect(outgoing).toHaveLength(2);
    expect(replyJobs(s)).toBe(1);
  });

  it('тот же ключ в другом чате — это новый ответ (201)', async () => {
    const { s, chatId } = await chatWithQuestion();
    await deliver(s, { text: 'второй посетитель' }, 777);
    const list = await cabinetCall(s.app, 'GET', '/api/chats', s.owner);
    const otherChat = list
      .json<{ chats: { id: string }[] }>()
      .chats.map((chat) => chat.id)
      .find((id) => id !== chatId);
    const key = newKey();

    const first = await reply(s, chatId, key);
    const second = await reply(s, otherChat ?? '', key);

    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(chatMessageResponseSchema.parse(second.json()).message.id).not.toBe(
      chatMessageResponseSchema.parse(first.json()).message.id,
    );
  });
});

// ---------- удаление сайта и бота рядом с политиками удаления ----------

describe('удаление сайта и бота по-прежнему работает', () => {
  it('сайт с визитами (привязанным к чату и без): 204, все визиты сайта удалены, чат цел', async () => {
    const s = await chatSetup(opened, database);
    const linked = await newVisit(database, s, 'T27SiteLinked001');
    const fresh = await newVisit(database, s, 'T27SiteFresh0001');
    const expired = await newVisit(database, s, 'T27SiteExpired01', {
      expiresAt: new Date(Date.now() - 86_400_000),
    });
    await deliver(s, { text: '/start v_T27SiteLinked001' });
    const links = await database.db
      .select()
      .from(conversationVisits)
      .where(eq(conversationVisits.visitId, linked));
    expect(links).toHaveLength(1);

    const removed = await cabinetCall(s.app, 'DELETE', `/api/sites/${s.siteId}`, s.owner);

    expect(removed.statusCode, removed.body).toBe(204);
    const left = await database.db
      .select({ id: visits.id })
      .from(visits)
      .where(inArray(visits.id, [linked, fresh, expired]));
    expect(left).toEqual([]);
    const chats = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.accountId, s.owner.accountId));
    expect(chats).toHaveLength(1);
  });

  it('бот с событиями и чатами: 204, чаты удалены; отвязанный истёкший визит и старые события дочищает очистка', async () => {
    const s = await chatSetup(opened, database);
    const visitId = await newVisit(database, s, 'T27BotVisit00001');
    await deliver(s, { text: '/start v_T27BotVisit00001' });
    await deliver(s, { text: 'ещё вопрос' }, 556);
    expect(
      await database.db
        .select()
        .from(conversationVisits)
        .where(eq(conversationVisits.visitId, visitId)),
    ).toHaveLength(1);
    // Визит истёк, но привязан к чату: очистка его не трогает.
    await database.db
      .update(visits)
      .set({ expiresAt: sql`now() - interval '1 day'` })
      .where(eq(visits.id, visitId));
    await runCleanup({ batchSize: 1000, maxRowsPerPass: 1_000_000 });
    expect(
      await database.db.select({ id: visits.id }).from(visits).where(eq(visits.id, visitId)),
    ).toHaveLength(1);
    const events = await database.db
      .select({ id: platformUpdates.id })
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, s.bot.id));
    expect(events.length).toBeGreaterThanOrEqual(2);

    const removed = await cabinetCall(s.app, 'DELETE', `/api/bots/${s.bot.id}`, s.owner);

    expect(removed.statusCode, removed.body).toBe(204);
    const chats = await database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.clientBotId, s.bot.id));
    expect(chats).toEqual([]);
    // Визит остался (источник уже не нужен чату, но удаляет его только очистка).
    expect(
      await database.db.select({ id: visits.id }).from(visits).where(eq(visits.id, visitId)),
    ).toHaveLength(1);

    // События удалённого бота старше 30 дней и отвязанный истёкший визит дочищаются.
    await database.db
      .update(platformUpdates)
      .set({ receivedAt: sql`now() - interval '31 days'` })
      .where(eq(platformUpdates.botId, s.bot.id));
    await runCleanup({ batchSize: 1000, maxRowsPerPass: 1_000_000 });

    expect(
      await database.db.select({ id: visits.id }).from(visits).where(eq(visits.id, visitId)),
    ).toEqual([]);
    expect(
      await database.db
        .select({ id: platformUpdates.id })
        .from(platformUpdates)
        .where(eq(platformUpdates.botId, s.bot.id)),
    ).toEqual([]);
  });
});
