import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { clientBotSchema, type ClientBot } from '@saas/shared';
import { clientBots, platformUpdates } from '../src/db/index.ts';
import { botsApp, cabinetCall, newOwner, type Person } from './helpers/bots-app.ts';
import { fakeBotsRuntime, newBotToken, type FakeBotsRuntime } from './helpers/fake-platform.ts';
import { captureLogs, type LogCapture } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024, tester: вебхук бота. Секрет, чужие и негодные номера, отключённый и удалённый
// бот, повторы, форма, тело, пределы, методы. Telegram: заглушка.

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

type Connected = { bot: ClientBot; secret: string; owner: Person; token: string };

function open(runtime: FakeBotsRuntime, logs?: LogCapture): FastifyInstance {
  const app = botsApp(runtime, logs);
  opened.push(app);
  return app;
}

async function connectedBot(
  app: FastifyInstance,
  runtime: FakeBotsRuntime,
  owner?: Person,
): Promise<Connected> {
  const person = owner ?? (await newOwner(database));
  const token = newBotToken(runtime.platforms.telegram);
  const response = await cabinetCall(app, 'POST', '/api/bots', person, { token });
  expect(response.statusCode).toBe(201);
  const bot = clientBotSchema.parse(response.json<{ bot: unknown }>().bot);
  const secret = runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
  return { bot, secret, owner: person, token };
}

function post(
  app: FastifyInstance,
  botId: string,
  secret: string | undefined,
  payload: unknown,
  headers: Record<string, string> = {},
) {
  const all: Record<string, string> = { 'content-type': 'application/json', ...headers };
  if (secret !== undefined) {
    all['x-telegram-bot-api-secret-token'] = secret;
  }
  return app.inject({
    method: 'POST',
    url: `/api/webhooks/telegram/${botId}`,
    headers: all,
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

const message = (updateId: number, text = 'Здравствуйте') => ({
  update_id: updateId,
  message: {
    message_id: 1,
    date: 1795693057,
    chat: { id: 555, type: 'private' },
    from: { id: 555, is_bot: false, first_name: 'Анна' },
    text,
  },
});

const updatesOf = (botId: string) =>
  database.db.select().from(platformUpdates).where(eq(platformUpdates.botId, botId));

describe('вебхук: секрет и номер бота', () => {
  it('секрет другого бота того же аккаунта: 401', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const first = await connectedBot(app, runtime);
    const second = await connectedBot(app, runtime, first.owner);

    const response = await post(app, second.bot.id, first.secret, message(1));

    expect(response.statusCode).toBe(401);
    expect(await updatesOf(second.bot.id)).toEqual([]);
  });

  it('секрет с лишним символом, обрезанный, в другом регистре: 401', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    const swapped = secret.replace(/[a-z]/, (letter) => letter.toUpperCase());

    for (const wrong of [`${secret}x`, secret.slice(0, -1), swapped, 'A'.repeat(257)]) {
      expect((await post(app, bot.id, wrong, message(1))).statusCode, wrong).toBe(401);
    }
    expect(await updatesOf(bot.id)).toEqual([]);
  });

  it('секрет в другом заголовке или в адресе: 401', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const inOtherHeader = await post(app, bot.id, undefined, message(1), {
      authorization: `Bearer ${secret}`,
    });
    const inQuery = await app.inject({
      method: 'POST',
      url: `/api/webhooks/telegram/${bot.id}?secret_token=${secret}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(message(2)),
    });

    expect(inOtherHeader.statusCode).toBe(401);
    expect(inQuery.statusCode).toBe(401);
  });

  it.each([
    ['не UUID', 'abc'],
    ['UUID с мусором', '11111111-1111-4111-8111-111111111111x'],
    ['SQL', "1' or '1'='1"],
    ['пустой', ''],
  ])('номер бота %s: 401 или 404, ничего не записано', async (_n, botId) => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { secret } = await connectedBot(app, runtime);

    const response = await post(app, encodeURIComponent(botId), secret, message(1));

    expect([401, 404]).toContain(response.statusCode);
    expect(runtime.queue.sent).toEqual([]);
  });

  it('номер бота в верхнем регистре: тот же бот, событие принято', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const response = await post(app, bot.id.toUpperCase(), secret, message(3));

    expect(response.statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toHaveLength(1);
  });

  it('бот чужого аккаунта с секретом своего бота: 401, события у чужого нет', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const mine = await connectedBot(app, runtime);
    const foreign = await connectedBot(app, runtime);

    const response = await post(app, foreign.bot.id, mine.secret, message(4));

    expect(response.statusCode).toBe(401);
    expect(await updatesOf(foreign.bot.id)).toEqual([]);
  });

  it('отключённый бот с неверным секретом: 401 (секрет раньше статуса)', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, owner } = await connectedBot(app, runtime);
    await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);

    expect((await post(app, bot.id, 'wrong', message(5))).statusCode).toBe(401);
  });

  it('бот отключён из-за отозванного токена (статус в базе): 200 без записи', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    await database.db
      .update(clientBots)
      .set({ status: 'disconnected' })
      .where(eq(clientBots.id, bot.id));

    const response = await post(app, bot.id, secret, message(6));

    expect(response.statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toEqual([]);
    expect(runtime.queue.sent).toEqual([]);
  });

  it('удалённый бот со старым секретом: 401, ничего не записано', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret, owner } = await connectedBot(app, runtime);
    expect((await cabinetCall(app, 'DELETE', `/api/bots/${bot.id}`, owner)).statusCode).toBe(204);

    const response = await post(app, bot.id, secret, message(7));

    expect(response.statusCode).toBe(401);
    expect(await updatesOf(bot.id)).toEqual([]);
    expect(runtime.queue.sent).toEqual([]);
  });

  it('после повторного подключения старый секрет больше не подходит', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret, owner, token } = await connectedBot(app, runtime);
    await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);
    expect((await cabinetCall(app, 'POST', '/api/bots', owner, { token })).statusCode).toBe(201);
    const fresh = runtime.platforms.telegram.webhookOf(token)?.secret ?? '';

    expect(fresh).not.toBe(secret);
    expect((await post(app, bot.id, secret, message(8))).statusCode).toBe(401);
    expect((await post(app, bot.id, fresh, message(9))).statusCode).toBe(200);
  });
});

describe('вебхук: методы, тело и форма', () => {
  it.each(['GET', 'PUT', 'DELETE', 'PATCH'] as const)(
    '%s на адрес вебхука: не 200, ничего не записано',
    async (method) => {
      const runtime = fakeBotsRuntime();
      const app = open(runtime);
      const { bot, secret } = await connectedBot(app, runtime);

      const response = await app.inject({
        method,
        url: `/api/webhooks/telegram/${bot.id}`,
        headers: { 'x-telegram-bot-api-secret-token': secret },
      });

      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(await updatesOf(bot.id)).toEqual([]);
    },
  );

  it('OPTIONS (предзапрос CORS): заголовков CORS нет', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot } = await connectedBot(app, runtime);

    const response = await app.inject({
      method: 'OPTIONS',
      url: `/api/webhooks/telegram/${bot.id}`,
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-methods']).toBeUndefined();
  });

  it.each([
    ['пустое тело', ''],
    ['null', 'null'],
    ['число', '42'],
    ['строка JSON', '"текст"'],
    ['update_id дробный', '{"update_id": 1.5}'],
    ['update_id отрицательный', '{"update_id": -1}'],
    ['обрезанный JSON', '{"update_id": 1, "message": {'],
  ])('%s: 200, запись в журнал, событие не записано', async (_n, body) => {
    const runtime = fakeBotsRuntime();
    const logs = captureLogs();
    const app = open(runtime, logs);
    const { bot, secret } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, body);

    expect(response.statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toEqual([]);
    expect(runtime.queue.sent).toEqual([]);
    expect(logs.text()).toContain('не прошло проверку формы');
  });

  it('тело не JSON по типу (text/plain): событие не записано, ответ не 5xx', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, 'просто текст', {
      'content-type': 'text/plain',
    });

    expect(response.statusCode).toBeLessThan(500);
    expect(await updatesOf(bot.id)).toEqual([]);
    expect(runtime.queue.sent).toEqual([]);
  });

  it('негодная форма с неверным секретом: 401 и в журнал о форме не пишется', async () => {
    const runtime = fakeBotsRuntime();
    const logs = captureLogs();
    const app = open(runtime, logs);
    const { bot } = await connectedBot(app, runtime);

    expect((await post(app, bot.id, 'wrong', { nope: 1 })).statusCode).toBe(401);
    expect(logs.text()).not.toContain('не прошло проверку формы');
  });

  it('тело чуть меньше предела (≈250 КБ): принято', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    const body = JSON.stringify(message(10, 'a'.repeat(250_000)));
    expect(body.length).toBeLessThan(262_144);

    expect((await post(app, bot.id, secret, body)).statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toHaveLength(1);
  });

  it('тело больше предела с неверным секретом: не 200, ничего не записано', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, 'wrong', message(11, 'a'.repeat(300_000)));

    expect([401, 413]).toContain(response.statusCode);
    expect(await updatesOf(bot.id)).toEqual([]);
  });

  it('содержимое события хранится как есть: юникод, эмодзи, <script>', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    const text = '<script>alert(1)</script> 👋 مرحبا "кавычки" \\ обратная черта';

    await post(app, bot.id, secret, message(12, text));

    const [row] = await updatesOf(bot.id);
    expect(row?.payload).toEqual(message(12, text));
  });
});

describe('вебхук: повторы и пределы', () => {
  it('повтор неразобранного события: строка одна, задача ставится снова', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    await post(app, bot.id, secret, message(20));
    await post(app, bot.id, secret, message(20));

    expect(await updatesOf(bot.id)).toHaveLength(1);
    expect(runtime.queue.sent).toHaveLength(2);
    expect(runtime.queue.sent[0]?.data).toEqual(runtime.queue.sent[1]?.data);
  });

  it('повтор события с кодом сбоя: 200, новой задачи нет', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    await post(app, bot.id, secret, message(21));
    await database.db
      .update(platformUpdates)
      .set({ error: 'processing_failed' })
      .where(eq(platformUpdates.botId, bot.id));

    const repeat = await post(app, bot.id, secret, message(21));

    expect(repeat.statusCode).toBe(200);
    expect(runtime.queue.sent).toHaveLength(1);
  });

  it('предел на бота не задевает другого бота', async () => {
    const runtime = fakeBotsRuntime({ webhookByBot: { limit: 1, windowMs: 60_000 } });
    const app = open(runtime);
    const first = await connectedBot(app, runtime);
    const second = await connectedBot(app, runtime);

    expect((await post(app, first.bot.id, first.secret, message(1))).statusCode).toBe(200);
    expect((await post(app, first.bot.id, first.secret, message(2))).statusCode).toBe(429);
    expect((await post(app, second.bot.id, second.secret, message(1))).statusCode).toBe(200);
  });

  it('предел по IP: другой IP не задет; запрос сверх предела ничего не пишет', async () => {
    const runtime = fakeBotsRuntime({ webhookByIp: { limit: 1, windowMs: 60_000 } });
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    const from = (remoteAddress: string, updateId: number) =>
      app.inject({
        method: 'POST',
        url: `/api/webhooks/telegram/${bot.id}`,
        remoteAddress,
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': secret,
        },
        payload: JSON.stringify(message(updateId)),
      });

    expect((await from('149.154.160.1', 1)).statusCode).toBe(200);
    expect((await from('149.154.160.1', 2)).statusCode).toBe(429);
    expect((await from('91.108.4.1', 3)).statusCode).toBe(200);
    expect((await updatesOf(bot.id)).map((row) => row.updateId).sort()).toEqual([1, 3]);
  });

  it('предел по IP действует и на запросы без секрета (перебор секрета)', async () => {
    const runtime = fakeBotsRuntime({ webhookByIp: { limit: 3, windowMs: 60_000 } });
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const codes: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      codes.push((await post(app, bot.id, `guess${attempt}`, message(attempt))).statusCode);
    }
    codes.push((await post(app, bot.id, secret, message(99))).statusCode);

    expect(codes).toEqual([401, 401, 401, 429, 429]);
  });
});
