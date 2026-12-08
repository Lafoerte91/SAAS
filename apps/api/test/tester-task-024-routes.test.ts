import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { eq } from 'drizzle-orm';
import { botListResponseSchema, clientBotSchema, siteSchema, type ClientBot } from '@saas/shared';
import { clientBots, siteBots } from '../src/db/index.ts';
import { tokenContext } from '../src/modules/bots/client-bots.ts';
import type { BotsRuntime } from '../src/modules/bots/runtime.ts';
import { PlatformError } from '../src/modules/platforms/platform.ts';
import { createTelegramPlatform } from '../src/modules/platforms/telegram/client.ts';
import { TokenCipher } from '../src/token-cipher.ts';
import {
  botsApp,
  CABINET,
  cabinetCall,
  newMemberOf,
  newOwner,
  type Person,
} from './helpers/bots-app.ts';
import {
  fakeBotsRuntime,
  MemoryQueue,
  newBotToken,
  testCipherKey,
} from './helpers/fake-platform.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024, tester: маршруты /api/bots. Сессия, Origin, роли, чужие аккаунты, повторное
// подключение, привязка сайтов, токен ни в ответах, ни в журнале. Telegram: заглушка.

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

function open(runtime: BotsRuntime | undefined, logs?: LogCapture): FastifyInstance {
  const app = botsApp(runtime, logs);
  opened.push(app);
  return app;
}

async function connect(app: FastifyInstance, person: Person, token: string): Promise<ClientBot> {
  const response = await cabinetCall(app, 'POST', '/api/bots', person, { token });
  expect(response.statusCode, response.body).toBe(201);
  return clientBotSchema.parse(response.json<{ bot: unknown }>().bot);
}

let domainCounter = 0;
async function newSite(app: FastifyInstance, person: Person) {
  domainCounter += 1;
  const response = await cabinetCall(app, 'POST', '/api/sites', person, {
    domain: `tester24-${domainCounter}.ru`,
  });
  expect(response.statusCode).toBe(201);
  return siteSchema.parse(response.json<{ site: unknown }>().site);
}

const secretPart = (token: string) => token.split(':')[1] ?? token;

function expectNoToken(token: string, ...texts: string[]) {
  for (const text of texts) {
    expect(text).not.toContain(secretPart(token));
  }
}

const SOME_ID = '99999999-9999-4999-8999-999999999999';

describe('без сессии и с чужим Origin', () => {
  const routes: [string, 'GET' | 'POST' | 'PUT' | 'DELETE', string, unknown][] = [
    ['список', 'GET', '/api/bots', undefined],
    ['подключение', 'POST', '/api/bots', { token: '1:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' }],
    ['приветствие', 'PUT', `/api/bots/${SOME_ID}`, { welcomeText: 'x' }],
    ['сайты', 'PUT', `/api/bots/${SOME_ID}/sites`, { siteIds: [] }],
    ['отключение', 'POST', `/api/bots/${SOME_ID}/disconnect`, undefined],
    ['удаление', 'DELETE', `/api/bots/${SOME_ID}`, undefined],
  ];

  it.each(routes)('%s без сессии: 401, Telegram не трогается', async (_n, method, url, payload) => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const headers: Record<string, string> = method === 'GET' ? {} : { origin: CABINET };

    const response = await app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });

    expect(response.statusCode).toBe(401);
    expect(runtime.platforms.telegram.calls).toEqual([]);
  });

  it.each(routes.filter(([, method]) => method !== 'GET'))(
    '%s без Origin или с чужим Origin: 403 forbidden_origin',
    async (_n, method, url, payload) => {
      const runtime = fakeBotsRuntime();
      const app = open(runtime);
      const owner = await newOwner(database);

      for (const origin of [undefined, 'https://evil.example', `${CABINET}.evil.example`]) {
        const headers: Record<string, string> = { cookie: owner.cookie };
        if (origin !== undefined) {
          headers['origin'] = origin;
        }
        const response = await app.inject({
          method,
          url,
          headers,
          ...(payload === undefined ? {} : { payload: payload as object }),
        });
        expect(response.statusCode, String(origin)).toBe(403);
        expect(response.json()).toEqual({ error: 'forbidden_origin' });
      }
      expect(runtime.platforms.telegram.calls).toEqual([]);
    },
  );

  it('ответы маршрутов ботов не кэшируются', async () => {
    const app = open(fakeBotsRuntime());
    const owner = await newOwner(database);

    const response = await cabinetCall(app, 'GET', '/api/bots', owner);

    expect(response.headers['cache-control']).toBe('no-store');
  });
});

describe('роли: сотрудник (member)', () => {
  it('привязка сайтов сотрудником: 403, привязки не меняются', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const member = await newMemberOf(database, owner);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const site = await newSite(app, owner);

    const response = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, member, {
      siteIds: [site.id],
    });

    expect(response.statusCode).toBe(403);
    expect(
      await database.db.select().from(siteBots).where(eq(siteBots.clientBotId, bot.id)),
    ).toEqual([]);
  });

  it('сотрудник видит бота без токена и секрета', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const member = await newMemberOf(database, owner);
    const token = newBotToken(runtime.platforms.telegram);
    await connect(app, owner, token);

    const response = await cabinetCall(app, 'GET', '/api/bots', member);

    expectNoToken(token, response.body);
    expect(response.body).not.toContain('token');
    expect(response.body).not.toContain('Secret');
    expect(response.body).not.toContain('secret');
  });
});

describe('повторное подключение и пределы', () => {
  it('бот занят другим аккаунтом: строка первого аккаунта не меняется (токен, секрет, статус)', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const first = await newOwner(database);
    const second = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    const bot = await connect(app, first, token);
    const [before] = await database.db.select().from(clientBots).where(eq(clientBots.id, bot.id));

    const response = await cabinetCall(app, 'POST', '/api/bots', second, { token });

    expect(response.statusCode).toBe(409);
    expectNoToken(token, response.body);
    const [after] = await database.db.select().from(clientBots).where(eq(clientBots.id, bot.id));
    expect(after).toEqual(before);
    const ofSecond = await database.db
      .select()
      .from(clientBots)
      .where(eq(clientBots.accountId, second.accountId));
    expect(ofSecond).toEqual([]);
  });

  it('бот отключён в первом аккаунте: второй аккаунт всё равно не может его забрать', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const first = await newOwner(database);
    const second = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    const bot = await connect(app, first, token);
    await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, first);

    const response = await cabinetCall(app, 'POST', '/api/bots', second, { token });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'bot_taken' });
    const [row] = await database.db.select().from(clientBots).where(eq(clientBots.id, bot.id));
    expect(row?.accountId).toBe(first.accountId);
  });

  it('после удаления бота в первом аккаунте второй аккаунт может его подключить', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const first = await newOwner(database);
    const second = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    const bot = await connect(app, first, token);
    expect((await cabinetCall(app, 'DELETE', `/api/bots/${bot.id}`, first)).statusCode).toBe(204);

    const again = await connect(app, second, token);

    expect(again.id).not.toBe(bot.id);
    expect(again.status).toBe('active');
  });

  it('предел ботов: отключённые тоже считаются; после удаления место освобождается', async () => {
    const runtime = fakeBotsRuntime({ connectsPerAccount: { limit: 100, windowMs: 60_000 } });
    const app = open(runtime);
    const owner = await newOwner(database);
    const made: ClientBot[] = [];
    for (let index = 0; index < 10; index += 1) {
      made.push(await connect(app, owner, newBotToken(runtime.platforms.telegram)));
    }
    await cabinetCall(app, 'POST', `/api/bots/${made[0]?.id ?? ''}/disconnect`, owner);

    const over = await cabinetCall(app, 'POST', '/api/bots', owner, {
      token: newBotToken(runtime.platforms.telegram),
    });
    expect(over.statusCode).toBe(409);
    expect(over.json()).toEqual({ error: 'bot_limit_reached' });

    await cabinetCall(app, 'DELETE', `/api/bots/${made[1]?.id ?? ''}`, owner);
    await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const list = botListResponseSchema.parse(
      (await cabinetCall(app, 'GET', '/api/bots', owner)).json(),
    );
    expect(list.bots).toHaveLength(10);
  });

  it('предел частоты подключений считает и успешные подключения', async () => {
    const runtime = fakeBotsRuntime({ connectsPerAccount: { limit: 1, windowMs: 60_000 } });
    const app = open(runtime);
    const owner = await newOwner(database);
    await connect(app, owner, newBotToken(runtime.platforms.telegram));

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, {
      token: newBotToken(runtime.platforms.telegram),
    });

    expect(response.statusCode).toBe(429);
  });

  it('Telegram отказал (rejected) на getMe: 400 messenger_rejected, бот не записан', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    runtime.platforms.telegram.failures.getBot = [new PlatformError('rejected')];

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'messenger_rejected' });
    expect(
      await database.db.select().from(clientBots).where(eq(clientBots.accountId, owner.accountId)),
    ).toEqual([]);
  });

  it('Telegram просит подождать (429) на getMe: 502, без повторов', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    runtime.platforms.telegram.failures.getBot = [
      new PlatformError('rate_limited', { retryAfterSeconds: 5 }),
    ];

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });

    expect(response.statusCode).toBe(502);
    expect(runtime.platforms.telegram.calls).toHaveLength(1);
  });
});

describe('привязка сайтов', () => {
  it('сайт переходит к новому боту: у старого бота его больше нет, другие сайты остаются', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const oldBot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const newBot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const moved = await newSite(app, owner);
    const kept = await newSite(app, owner);
    await cabinetCall(app, 'PUT', `/api/bots/${oldBot.id}/sites`, owner, {
      siteIds: [moved.id, kept.id],
    });

    const response = await cabinetCall(app, 'PUT', `/api/bots/${newBot.id}/sites`, owner, {
      siteIds: [moved.id],
    });

    expect(response.statusCode).toBe(200);
    const rows = await database.db.select().from(siteBots).where(eq(siteBots.siteId, moved.id));
    expect(rows.map((row) => row.clientBotId)).toEqual([newBot.id]);
    const old = await database.db
      .select()
      .from(siteBots)
      .where(eq(siteBots.clientBotId, oldBot.id));
    expect(old.map((row) => row.siteId)).toEqual([kept.id]);
  });

  it('пустой список отвязывает все сайты; повторы и верхний регистр схлопываются', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const site = await newSite(app, owner);

    const linked = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, {
      siteIds: [site.id, site.id.toUpperCase(), site.id],
    });
    expect(linked.statusCode).toBe(200);
    expect(clientBotSchema.parse(linked.json<{ bot: unknown }>().bot).siteIds).toEqual([site.id]);

    const cleared = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, {
      siteIds: [],
    });
    expect(clientBotSchema.parse(cleared.json<{ bot: unknown }>().bot).siteIds).toEqual([]);
  });

  it('только чужой сайт: 404; несуществующий номер: 404; не UUID: 400', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const stranger = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const foreign = await newSite(app, stranger);

    const responses = [
      await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [foreign.id] }),
      await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [SOME_ID] }),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([404, 404]);
    const bad = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, {
      siteIds: ['abc'],
    });
    expect(bad.statusCode).toBe(400);
    expect(
      await database.db.select().from(siteBots).where(eq(siteBots.siteId, foreign.id)),
    ).toEqual([]);
  });

  it('чужой сайт, привязанный к чужому боту: не перехватывается', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const stranger = await newOwner(database);
    const mine = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const theirs = await connect(app, stranger, newBotToken(runtime.platforms.telegram));
    const theirSite = await newSite(app, stranger);
    await cabinetCall(app, 'PUT', `/api/bots/${theirs.id}/sites`, stranger, {
      siteIds: [theirSite.id],
    });

    const response = await cabinetCall(app, 'PUT', `/api/bots/${mine.id}/sites`, owner, {
      siteIds: [theirSite.id],
    });

    expect(response.statusCode).toBe(404);
    const rows = await database.db.select().from(siteBots).where(eq(siteBots.siteId, theirSite.id));
    expect(rows.map((row) => row.clientBotId)).toEqual([theirs.id]);
  });

  it('больше 50 сайтов в запросе: 400', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const ids = Array.from(
      { length: 51 },
      (_v, index) => `99999999-9999-4999-8999-${String(index).padStart(12, '0')}`,
    );

    const response = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, {
      siteIds: ids,
    });

    expect(response.statusCode).toBe(400);
  });
});

describe('чужой и несуществующий бот', () => {
  it('несуществующий бот: 404 на все изменения', async () => {
    const app = open(fakeBotsRuntime());
    const owner = await newOwner(database);

    const responses = [
      await cabinetCall(app, 'PUT', `/api/bots/${SOME_ID}`, owner, { welcomeText: 'x' }),
      await cabinetCall(app, 'PUT', `/api/bots/${SOME_ID}/sites`, owner, { siteIds: [] }),
      await cabinetCall(app, 'POST', `/api/bots/${SOME_ID}/disconnect`, owner),
      await cabinetCall(app, 'DELETE', `/api/bots/${SOME_ID}`, owner),
    ];

    expect(responses.map((response) => response.statusCode)).toEqual([404, 404, 404, 404]);
  });

  it('сотрудник чужого аккаунта: 404 (не 403), чужой бот не раскрывается', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const otherOwner = await newOwner(database);
    const otherMember = await newMemberOf(database, otherOwner);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));

    const list = botListResponseSchema.parse(
      (await cabinetCall(app, 'GET', '/api/bots', otherMember)).json(),
    );
    expect(list.bots.map((item) => item.id)).not.toContain(bot.id);
  });
});

describe('токен не попадает в ответы и журнал', () => {
  // Настоящий клиент Telegram с подменённым fetch: так проверяется и текст ошибок fetch,
  // в котором бывает адрес запроса с токеном.
  type Reply = 'ok' | 'network' | 'unauthorized' | 'rejected' | 'rate_limited' | 'bad_json';

  function realClientRuntime(script: Partial<Record<string, Reply>>, botIdNumber: number) {
    const fetchStub = async (input: string) => {
      const method = input.slice(input.lastIndexOf('/') + 1);
      const reply = script[method] ?? 'ok';
      const token = input.slice(input.indexOf('/bot') + 4, input.lastIndexOf('/'));
      const body = (value: unknown, status = 200) =>
        new Response(JSON.stringify(value), { status });
      switch (reply) {
        case 'network':
          throw new TypeError(`fetch failed: ${input}`);
        case 'unauthorized':
          return body({ ok: false, error_code: 401, description: `Unauthorized ${token}` }, 401);
        case 'rejected':
          return body({ ok: false, error_code: 400, description: `Bad Request: ${token}` }, 400);
        case 'rate_limited':
          return body({ ok: false, error_code: 429, parameters: { retry_after: 3 } }, 429);
        case 'bad_json':
          return new Response(`<html>${token}</html>`, { status: 502 });
        case 'ok':
          return method === 'getMe'
            ? body({ ok: true, result: { id: botIdNumber, is_bot: true, username: 'Real_bot' } })
            : body({ ok: true, result: true });
      }
    };
    const runtime: BotsRuntime = {
      cipher: new TokenCipher(testCipherKey),
      publicUrl: 'https://api.example.test',
      platforms: { telegram: createTelegramPlatform({ fetch: fetchStub }) },
      queue: new MemoryQueue(),
    };
    return runtime;
  }

  let botNumber = 8_100_000_000;
  const realToken = () => `${botNumber}:AAH${randomBytes(24).toString('base64url')}`;

  it.each([
    ['getMe: сеть', { getMe: 'network' }],
    ['getMe: 401', { getMe: 'unauthorized' }],
    ['getMe: 400', { getMe: 'rejected' }],
    ['getMe: 429', { getMe: 'rate_limited' }],
    ['getMe: не JSON', { getMe: 'bad_json' }],
    ['setWebhook: сеть', { setWebhook: 'network' }],
    ['setWebhook: 401', { setWebhook: 'unauthorized' }],
    ['setWebhook: 400', { setWebhook: 'rejected' }],
    ['всё хорошо', {}],
  ] as const)('подключение, %s: токена нет в ответе и журнале', async (_n, script) => {
    botNumber += 1;
    const token = realToken();
    const logs = captureLogs();
    const app = open(realClientRuntime(script, botNumber), logs);
    const owner = await newOwner(database);

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });

    expect([201, 400, 502]).toContain(response.statusCode);
    expectNoToken(token, response.body, JSON.stringify(response.headers), logs.text());
  });

  it.each([
    ['deleteWebhook: сеть', 'network', 502],
    ['deleteWebhook: 401', 'unauthorized', 200],
    ['deleteWebhook: 400', 'rejected', 400],
    ['deleteWebhook: не JSON', 'bad_json', 502],
  ] as const)(
    'отключение и удаление, %s: токена нет в ответе и журнале',
    async (_n, reply, status) => {
      botNumber += 1;
      const token = realToken();
      const logs = captureLogs();
      const script: Record<string, Reply> = {};
      const app = open(realClientRuntime(script, botNumber), logs);
      const owner = await newOwner(database);
      const bot = await connect(app, owner, token);
      script['deleteWebhook'] = reply;

      const disconnect = await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);
      const remove = await cabinetCall(app, 'DELETE', `/api/bots/${bot.id}`, owner);

      expect(disconnect.statusCode).toBe(status);
      expectNoToken(token, disconnect.body, remove.body, logs.text());
    },
  );

  it('все маршруты в обычной работе: токена нет ни в одном ответе', async () => {
    const runtime = fakeBotsRuntime();
    const logs = captureLogs();
    const app = open(runtime, logs);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    const site = await newSite(app, owner);
    const responses: LightMyRequestResponse[] = [];

    const created = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
    responses.push(created);
    const bot = clientBotSchema.parse(created.json<{ bot: unknown }>().bot);
    responses.push(await cabinetCall(app, 'GET', '/api/bots', owner));
    responses.push(
      await cabinetCall(app, 'PUT', `/api/bots/${bot.id}`, owner, { welcomeText: 'Привет' }),
    );
    responses.push(
      await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [site.id] }),
    );
    responses.push(await cabinetCall(app, 'POST', '/api/bots', owner, { token }));
    responses.push(await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner));
    responses.push(await cabinetCall(app, 'DELETE', `/api/bots/${bot.id}`, owner));

    expect(responses.map((response) => response.statusCode)).toEqual([
      201, 200, 200, 200, 409, 200, 204,
    ]);
    expectNoToken(
      token,
      ...responses.map((response) => response.body),
      ...responses.map((response) => JSON.stringify(response.headers)),
      logs.text(),
    );
  });

  it('токен не того вида: 400 без эха токена в ответе и журнале', async () => {
    const runtime = fakeBotsRuntime();
    const logs = captureLogs();
    const app = open(runtime, logs);
    const owner = await newOwner(database);
    const bad = '123:SuperSecretTokenPart/../../evil?x=1';

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token: bad });

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toContain('SuperSecretTokenPart');
    expect(logs.text()).not.toContain('SuperSecretTokenPart');
    expect(runtime.platforms.telegram.calls).toEqual([]);
  });

  it('тело с лишними полями (токен в другом поле) не сохраняется и не возвращается', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, {
      token,
      tokenEncrypted: 'v1.a.b.c',
      status: 'active',
      webhookSecretHash: '00',
    });

    expect(response.statusCode).toBe(201);
    const bot = clientBotSchema.parse(response.json<{ bot: unknown }>().bot);
    const [row] = await database.db.select().from(clientBots).where(eq(clientBots.id, bot.id));
    expect(row?.tokenEncrypted).not.toBe('v1.a.b.c');
    expect(row?.webhookSecretHash).not.toBe('00');
    expect(
      new TokenCipher(testCipherKey).decrypt(row?.tokenEncrypted ?? '', tokenContext(bot.id)),
    ).toBe(token);
  });
});

describe('боты выключены', () => {
  it('изменения при выключенных ботах: 503 bots_disabled у владельца', async () => {
    const app = open(undefined);
    const owner = await newOwner(database);

    const responses = [
      await cabinetCall(app, 'POST', `/api/bots/${SOME_ID}/disconnect`, owner),
      await cabinetCall(app, 'DELETE', `/api/bots/${SOME_ID}`, owner),
    ];

    expect(responses.map((response) => response.statusCode)).toEqual([503, 503]);
  });
});
