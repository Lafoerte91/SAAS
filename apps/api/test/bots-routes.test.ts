import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { botListResponseSchema, clientBotSchema, siteSchema, type ClientBot } from '@saas/shared';
import { botWebhooks, clientBots, conversations, siteBots } from '../src/db/index.ts';
import { tokenContext } from '../src/modules/bots/client-bots.ts';
import { PlatformError } from '../src/modules/platforms/platform.ts';
import { TokenCipher } from '../src/token-cipher.ts';
import { botsApp, cabinetCall, newMemberOf, newOwner, type Person } from './helpers/bots-app.ts';
import {
  fakeBotsRuntime,
  newBotToken,
  testCipherKey,
  type FakeBotsRuntime,
} from './helpers/fake-platform.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024: подключение ботов в кабинете. Telegram заменён заглушкой, в сеть тесты не ходят.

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

function open(runtime: FakeBotsRuntime | undefined): FastifyInstance {
  const app = botsApp(runtime);
  opened.push(app);
  return app;
}

async function connect(app: FastifyInstance, person: Person, token: string): Promise<ClientBot> {
  const response = await cabinetCall(app, 'POST', '/api/bots', person, { token });
  expect(response.statusCode, response.body).toBe(201);
  return clientBotSchema.parse(response.json<{ bot: unknown }>().bot);
}

async function newSite(app: FastifyInstance, person: Person, domain: string) {
  const response = await cabinetCall(app, 'POST', '/api/sites', person, { domain });
  expect(response.statusCode).toBe(201);
  return siteSchema.parse(response.json<{ site: unknown }>().site);
}

async function rowOf(botId: string) {
  const [row] = await database.db.select().from(clientBots).where(eq(clientBots.id, botId));
  return row;
}

describe('боты выключены (нет ключа шифрования или публичного адреса)', () => {
  it('список работает и говорит «выключено», подключение 503 bots_disabled', async () => {
    const app = open(undefined);
    const owner = await newOwner(database);

    const list = await cabinetCall(app, 'GET', '/api/bots', owner);
    expect(botListResponseSchema.parse(list.json())).toEqual({ bots: [], enabled: false });

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, {
      token: '1:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'bots_disabled' });
  });

  it('вебхуков нет: адрес вебхука 404', async () => {
    const app = open(undefined);

    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/telegram/11111111-1111-4111-8111-111111111111',
      payload: { update_id: 1 },
    });

    expect(response.statusCode).toBe(404);
  });
});

describe('подключение бота', () => {
  it('getMe, запись, вебхук с номером бота и секретом, статус active', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram, 'Shop_Test_bot');

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, {
      token: `  ${token} `,
      username: 'evil_bot',
      accountId: '11111111-1111-4111-8111-111111111111',
    });

    expect(response.statusCode).toBe(201);
    expect(response.body).not.toContain(token.split(':')[1]);
    const bot = clientBotSchema.parse(response.json<{ bot: unknown }>().bot);
    expect(bot).toMatchObject({
      platform: 'telegram',
      username: 'Shop_Test_bot',
      status: 'active',
      siteIds: [],
    });
    expect(bot.welcomeText.length).toBeGreaterThan(0);

    const webhook = runtime.platforms.telegram.webhookOf(token);
    expect(webhook?.url).toBe(`https://api.example.test/api/webhooks/telegram/${bot.id}`);
    expect(webhook?.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const row = await rowOf(bot.id);
    expect(row?.accountId).toBe(owner.accountId);
    expect(row?.webhookSecretHash).toBe(
      createHash('sha256')
        .update(webhook?.secret ?? '')
        .digest('hex'),
    );
    expect(row?.tokenEncrypted).not.toContain(token.split(':')[1]);
    const cipher = new TokenCipher(testCipherKey);
    expect(cipher.decrypt(row?.tokenEncrypted ?? '', tokenContext(bot.id))).toBe(token);
    const [pointer] = await database.db
      .select()
      .from(botWebhooks)
      .where(eq(botWebhooks.clientBotId, bot.id));
    expect(pointer?.accountId).toBe(owner.accountId);
  });

  it('токен не того вида: 400 до запроса к Telegram', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token: 'abc' });

    expect(response.statusCode).toBe(400);
    expect(runtime.platforms.telegram.calls).toEqual([]);
  });

  it('Telegram не знает токен: 400 invalid_bot_token, бот не записан, токен не в журнале', async () => {
    const runtime = fakeBotsRuntime();
    const logs = captureLogs();
    const app = botsApp(runtime, logs);
    opened.push(app);
    const owner = await newOwner(database);
    const token = '123456:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_bot_token' });
    const rows = await database.db
      .select()
      .from(clientBots)
      .where(eq(clientBots.accountId, owner.accountId));
    expect(rows).toEqual([]);
    expect(logs.text()).not.toContain('AAHdqTcv');
  });

  it('сеть недоступна на getMe: 502 messenger_unavailable', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    runtime.platforms.telegram.failures.getBot = [new PlatformError('unavailable')];

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: 'messenger_unavailable' });
  });

  it('тот же бот второй раз в том же аккаунте: 409 bot_already_connected, вебхук не трогается', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    await connect(app, owner, token);
    const webhooksBefore = runtime.platforms.telegram.calls.filter(
      (call) => call.method === 'setWebhook',
    ).length;

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'bot_already_connected' });
    const webhooksAfter = runtime.platforms.telegram.calls.filter(
      (call) => call.method === 'setWebhook',
    ).length;
    expect(webhooksAfter).toBe(webhooksBefore);
  });

  it('тот же бот в другом аккаунте: 409 bot_taken, вебхук первого не перехвачен', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const first = await newOwner(database);
    const second = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    const bot = await connect(app, first, token);

    const response = await cabinetCall(app, 'POST', '/api/bots', second, { token });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'bot_taken' });
    expect(runtime.platforms.telegram.webhookOf(token)?.url).toContain(bot.id);
    const setCalls = runtime.platforms.telegram.calls.filter(
      (call) => call.method === 'setWebhook',
    );
    expect(setCalls).toHaveLength(1);
  });

  it('вебхук не поставился: 502, бот отключён; повтор тем же токеном подключает его', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    runtime.platforms.telegram.failures.setWebhook = [new PlatformError('unavailable')];

    const failed = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
    expect(failed.statusCode).toBe(502);
    const list = botListResponseSchema.parse(
      (await cabinetCall(app, 'GET', '/api/bots', owner)).json(),
    );
    expect(list.bots.map((bot) => bot.status)).toEqual(['disconnected']);

    const bot = await connect(app, owner, token);
    expect(bot.id).toBe(list.bots[0]?.id);
    expect(bot.status).toBe('active');
  });

  it('новый токен отключённого бота (после /token в BotFather): тот же бот, новые токен и секрет', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const oldToken = newBotToken(runtime.platforms.telegram);
    const bot = await connect(app, owner, oldToken);
    await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);
    const identity = runtime.platforms.telegram.bots.get(oldToken);
    const newToken = `${identity?.messengerBotId ?? ''}:AAHnewnewnewnewnewnewnewnewnewnew`;
    runtime.platforms.telegram.bots.set(newToken, {
      messengerBotId: identity?.messengerBotId ?? '',
      username: identity?.username ?? '',
    });
    const oldHash = (await rowOf(bot.id))?.webhookSecretHash;

    const again = await connect(app, owner, newToken);

    expect(again.id).toBe(bot.id);
    const row = await rowOf(bot.id);
    expect(row?.webhookSecretHash).not.toBe(oldHash);
    expect(
      new TokenCipher(testCipherKey).decrypt(row?.tokenEncrypted ?? '', tokenContext(bot.id)),
    ).toBe(newToken);
  });

  it('сотрудник (member) видит список, но подключить не может: 403', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const member = await newMemberOf(database, owner);
    await connect(app, owner, newBotToken(runtime.platforms.telegram));

    const list = await cabinetCall(app, 'GET', '/api/bots', member);
    expect(botListResponseSchema.parse(list.json()).bots).toHaveLength(1);

    const response = await cabinetCall(app, 'POST', '/api/bots', member, {
      token: newBotToken(runtime.platforms.telegram),
    });
    expect(response.statusCode).toBe(403);
    expect(
      runtime.platforms.telegram.calls.filter((call) => call.method === 'getBot'),
    ).toHaveLength(1);
  });

  it('предел частоты подключений на аккаунт: 429 до запроса к Telegram', async () => {
    const runtime = fakeBotsRuntime({ connectsPerAccount: { limit: 2, windowMs: 60_000 } });
    const app = open(runtime);
    const owner = await newOwner(database);
    const wrong = '1:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

    expect((await cabinetCall(app, 'POST', '/api/bots', owner, { token: wrong })).statusCode).toBe(
      400,
    );
    expect((await cabinetCall(app, 'POST', '/api/bots', owner, { token: wrong })).statusCode).toBe(
      400,
    );
    const limited = await cabinetCall(app, 'POST', '/api/bots', owner, { token: wrong });

    expect(limited.statusCode).toBe(429);
    expect(runtime.platforms.telegram.calls).toHaveLength(2);
    const other = await newOwner(database);
    expect((await cabinetCall(app, 'POST', '/api/bots', other, { token: wrong })).statusCode).toBe(
      400,
    );
  });

  it('предел 10 ботов на аккаунт: 11-й 409 bot_limit_reached, вебхук не ставится', async () => {
    const runtime = fakeBotsRuntime({ connectsPerAccount: { limit: 100, windowMs: 60_000 } });
    const app = open(runtime);
    const owner = await newOwner(database);
    for (let index = 0; index < 10; index += 1) {
      await connect(app, owner, newBotToken(runtime.platforms.telegram));
    }
    const token = newBotToken(runtime.platforms.telegram);

    const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'bot_limit_reached' });
    expect(runtime.platforms.telegram.webhookOf(token)).toBeUndefined();
  });
});

describe('приветствие и привязка к сайтам', () => {
  it('приветствие меняет владелец; пустое и длиннее 1000 символов: 400', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));

    const response = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}`, owner, {
      welcomeText: '  <b>Привет</b>, чем помочь?  ',
    });
    expect(response.statusCode).toBe(200);
    expect(clientBotSchema.parse(response.json<{ bot: unknown }>().bot).welcomeText).toBe(
      '<b>Привет</b>, чем помочь?',
    );

    for (const welcomeText of ['  ', 'я'.repeat(1001)]) {
      const bad = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}`, owner, { welcomeText });
      expect(bad.statusCode).toBe(400);
    }
    const member = await newMemberOf(database, owner);
    const byMember = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}`, member, {
      welcomeText: 'x',
    });
    expect(byMember.statusCode).toBe(403);
  });

  it('бот на несколько сайтов; сайт переходит к другому боту; у сайта один бот', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const first = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const second = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const siteA = await newSite(app, owner, 'a-bots.ru');
    const siteB = await newSite(app, owner, 'b-bots.ru');

    const linked = await cabinetCall(app, 'PUT', `/api/bots/${first.id}/sites`, owner, {
      siteIds: [siteA.id, siteB.id],
    });
    expect(linked.statusCode).toBe(200);
    expect(clientBotSchema.parse(linked.json<{ bot: unknown }>().bot).siteIds).toEqual(
      [siteA.id, siteB.id].sort(),
    );

    await cabinetCall(app, 'PUT', `/api/bots/${second.id}/sites`, owner, { siteIds: [siteB.id] });

    const list = botListResponseSchema.parse(
      (await cabinetCall(app, 'GET', '/api/bots', owner)).json(),
    );
    const byId = new Map(list.bots.map((bot) => [bot.id, bot.siteIds]));
    expect(byId.get(first.id)).toEqual([siteA.id]);
    expect(byId.get(second.id)).toEqual([siteB.id]);
    const rows = await database.db.select().from(siteBots).where(eq(siteBots.siteId, siteB.id));
    expect(rows).toHaveLength(1);
  });

  it('сайт другого аккаунта или несуществующий: 404, привязки не меняются', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const stranger = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const own = await newSite(app, owner, 'own-bots.ru');
    const foreign = await newSite(app, stranger, 'foreign-bots.ru');
    await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [own.id] });

    const response = await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, {
      siteIds: [own.id, foreign.id],
    });

    expect(response.statusCode).toBe(404);
    const rows = await database.db.select().from(siteBots).where(eq(siteBots.clientBotId, bot.id));
    expect(rows.map((row) => row.siteId)).toEqual([own.id]);
  });
});

describe('отключение и удаление', () => {
  it('отключение: deleteWebhook с токеном бота, статус disconnected', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    const bot = await connect(app, owner, token);

    const response = await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);

    expect(response.statusCode).toBe(200);
    expect(clientBotSchema.parse(response.json<{ bot: unknown }>().bot).status).toBe(
      'disconnected',
    );
    expect(runtime.platforms.telegram.calls.at(-1)).toEqual({ method: 'deleteWebhook', token });
  });

  it('токен уже отозван (401 на deleteWebhook): бот всё равно отключается', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    runtime.platforms.telegram.failures.deleteWebhook = [new PlatformError('unauthorized')];

    const response = await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);

    expect(response.statusCode).toBe(200);
    expect((await rowOf(bot.id))?.status).toBe('disconnected');
  });

  it('Telegram недоступен при отключении: 502, статус не меняется', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    runtime.platforms.telegram.failures.deleteWebhook = [new PlatformError('unavailable')];

    const response = await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);

    expect(response.statusCode).toBe(502);
    expect((await rowOf(bot.id))?.status).toBe('active');
  });

  it('удаление: вебхук снят, бот, привязки, указатель и чаты удалены', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const token = newBotToken(runtime.platforms.telegram);
    const bot = await connect(app, owner, token);
    const site = await newSite(app, owner, 'delete-bots.ru');
    await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [site.id] });
    await database.db.insert(conversations).values({
      accountId: owner.accountId,
      clientBotId: bot.id,
      platform: 'telegram',
      messengerUserId: '42',
    });

    const response = await cabinetCall(app, 'DELETE', `/api/bots/${bot.id}`, owner);

    expect(response.statusCode).toBe(204);
    expect(runtime.platforms.telegram.calls.at(-1)).toEqual({ method: 'deleteWebhook', token });
    expect(await rowOf(bot.id)).toBeUndefined();
    expect(
      await database.db.select().from(siteBots).where(eq(siteBots.clientBotId, bot.id)),
    ).toEqual([]);
    expect(
      await database.db.select().from(botWebhooks).where(eq(botWebhooks.clientBotId, bot.id)),
    ).toEqual([]);
    expect(
      await database.db.select().from(conversations).where(eq(conversations.clientBotId, bot.id)),
    ).toEqual([]);
  });

  it('сотрудник не отключает и не удаляет: 403, Telegram не трогается', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const member = await newMemberOf(database, owner);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const callsBefore = runtime.platforms.telegram.calls.length;

    expect(
      (await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, member)).statusCode,
    ).toBe(403);
    expect((await cabinetCall(app, 'DELETE', `/api/bots/${bot.id}`, member)).statusCode).toBe(403);
    expect(runtime.platforms.telegram.calls).toHaveLength(callsBefore);
    expect((await rowOf(bot.id))?.status).toBe('active');
  });
});

describe('изоляция аккаунтов', () => {
  it('чужой аккаунт не видит и не меняет бота: пустой список и 404 на всё', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const owner = await newOwner(database);
    const stranger = await newOwner(database);
    const bot = await connect(app, owner, newBotToken(runtime.platforms.telegram));
    const strangerSite = await newSite(app, stranger, 'stranger-bots.ru');
    const callsBefore = runtime.platforms.telegram.calls.length;

    const list = botListResponseSchema.parse(
      (await cabinetCall(app, 'GET', '/api/bots', stranger)).json(),
    );
    expect(list.bots).toEqual([]);
    const attempts = [
      cabinetCall(app, 'PUT', `/api/bots/${bot.id}`, stranger, { welcomeText: 'взлом' }),
      cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, stranger, {
        siteIds: [strangerSite.id],
      }),
      cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, stranger),
      cabinetCall(app, 'DELETE', `/api/bots/${bot.id}`, stranger),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.statusCode).toBe(404);
    }
    const row = await rowOf(bot.id);
    expect(row?.status).toBe('active');
    expect(row?.welcomeText).not.toBe('взлом');
    expect(runtime.platforms.telegram.calls).toHaveLength(callsBefore);
  });

  it('номер бота не UUID: 404', async () => {
    const app = open(fakeBotsRuntime());
    const owner = await newOwner(database);

    const response = await cabinetCall(app, 'PUT', '/api/bots/abc', owner, { welcomeText: 'x' });

    expect(response.statusCode).toBe(404);
  });
});
