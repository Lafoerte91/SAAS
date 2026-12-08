import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { clientBotSchema, type ClientBot } from '@saas/shared';
import { platformUpdates } from '../src/db/index.ts';
import { PLATFORM_UPDATES_QUEUE } from '../src/queue.ts';
import { botsApp, cabinetCall, newOwner, type Person } from './helpers/bots-app.ts';
import { fakeBotsRuntime, newBotToken, type FakeBotsRuntime } from './helpers/fake-platform.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024: вебхук бота клиента (ТЗ 10). Путь: секрет → форма → запись → очередь → 200.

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

async function connectedBot(app: FastifyInstance, runtime: FakeBotsRuntime): Promise<Connected> {
  const owner = await newOwner(database);
  const token = newBotToken(runtime.platforms.telegram);
  const response = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
  expect(response.statusCode).toBe(201);
  const bot = clientBotSchema.parse(response.json<{ bot: unknown }>().bot);
  const secret = runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
  return { bot, secret, owner, token };
}

function open(runtime: FakeBotsRuntime, log?: ReturnType<typeof captureLogs>): FastifyInstance {
  const app = botsApp(runtime, log);
  opened.push(app);
  return app;
}

function post(
  app: FastifyInstance,
  botId: string,
  secret: string | undefined,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
  if (secret !== undefined) {
    headers['x-telegram-bot-api-secret-token'] = secret;
  }
  return app.inject({
    method: 'POST',
    url: `/api/webhooks/telegram/${botId}`,
    headers,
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

async function updatesOf(botId: string) {
  return database.db.select().from(platformUpdates).where(eq(platformUpdates.botId, botId));
}

describe('вебхук: проверка секрета', () => {
  it('верный секрет: событие записано, задача в очереди, 200 без CORS', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret, owner } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, message(100), { origin: 'https://evil.ru' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    const rows = await updatesOf(bot.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId: owner.accountId,
      source: 'telegram',
      updateId: 100,
      processedAt: null,
    });
    expect(runtime.queue.sent).toEqual([
      {
        name: PLATFORM_UPDATES_QUEUE,
        data: { accountId: owner.accountId, platformUpdateId: rows[0]?.id },
      },
    ]);
  });

  it.each([
    ['без заголовка', undefined],
    ['неверный секрет', 'wrong-secret'],
    ['пустой', ''],
    ['недопустимые символы', 'секрет'],
  ])('%s: 401, ничего не записано', async (_name, secret) => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, message(1));

    expect(response.statusCode).toBe(401);
    expect(await updatesOf(bot.id)).toEqual([]);
    expect(runtime.queue.sent).toEqual([]);
  });

  it('секрет другого бота (чужой идентификатор в адресе): 401', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const first = await connectedBot(app, runtime);
    const second = await connectedBot(app, runtime);

    const response = await post(app, second.bot.id, first.secret, message(1));

    expect(response.statusCode).toBe(401);
    expect(await updatesOf(second.bot.id)).toEqual([]);
    expect(await updatesOf(first.bot.id)).toEqual([]);
  });

  it('неизвестный номер бота и номер не UUID: 401', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { secret } = await connectedBot(app, runtime);

    expect(
      (await post(app, '99999999-9999-4999-8999-999999999999', secret, message(1))).statusCode,
    ).toBe(401);
    expect((await post(app, 'abc', secret, message(1))).statusCode).toBe(401);
  });

  it('отключённый бот: 200, событие не записано и не в очереди', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret, owner } = await connectedBot(app, runtime);
    await cabinetCall(app, 'POST', `/api/bots/${bot.id}/disconnect`, owner);

    const response = await post(app, bot.id, secret, message(1));

    expect(response.statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toEqual([]);
    expect(runtime.queue.sent).toEqual([]);
  });
});

describe('вебхук: форма и повторы', () => {
  it.each([
    ['не JSON', '{не json'],
    ['без update_id', { message: {} }],
    ['update_id строкой', { update_id: 'x' }],
    ['массив', [1, 2]],
  ])('%s: запись в журнал и 200, событие не записано', async (_name, payload) => {
    const runtime = fakeBotsRuntime();
    const logs = captureLogs();
    const app = open(runtime, logs);
    const { bot, secret } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, payload);

    expect(response.statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toEqual([]);
    expect(runtime.queue.sent).toEqual([]);
    expect(logs.text()).toContain('не прошло проверку формы');
  });

  it('негодное тело с неверным секретом: 401 (секрет проверяется до формы)', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot } = await connectedBot(app, runtime);

    expect((await post(app, bot.id, 'wrong', '{не json')).statusCode).toBe(401);
  });

  it('повтор разобранного события: 200, второй строки и второй задачи нет', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    await post(app, bot.id, secret, message(7));
    const [row] = await updatesOf(bot.id);
    await database.db
      .update(platformUpdates)
      .set({ processedAt: new Date() })
      .where(eq(platformUpdates.id, row?.id ?? ''));

    const repeat = await post(app, bot.id, secret, message(7, 'другой текст'));

    expect(repeat.statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toHaveLength(1);
    expect(runtime.queue.sent).toHaveLength(1);
  });

  it('очередь недоступна: 500; повтор Telegram ставит задачу заново, строка одна', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);
    runtime.queue.failNext = true;

    const failed = await post(app, bot.id, secret, message(8));
    expect(failed.statusCode).toBe(500);

    const repeat = await post(app, bot.id, secret, message(8));
    expect(repeat.statusCode).toBe(200);
    expect(await updatesOf(bot.id)).toHaveLength(1);
    expect(runtime.queue.sent).toHaveLength(1);
  });

  it('один update_id у разных ботов: две разные строки', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const first = await connectedBot(app, runtime);
    const second = await connectedBot(app, runtime);

    await post(app, first.bot.id, first.secret, message(5));
    await post(app, second.bot.id, second.secret, message(5));

    expect(await updatesOf(first.bot.id)).toHaveLength(1);
    expect(await updatesOf(second.bot.id)).toHaveLength(1);
  });

  it('тело больше предела: 413', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, message(9, 'я'.repeat(300_000)));

    expect(response.statusCode).toBe(413);
    expect(await updatesOf(bot.id)).toEqual([]);
  });

  it('предел частоты на бота: 429', async () => {
    const runtime = fakeBotsRuntime({ webhookByBot: { limit: 2, windowMs: 60_000 } });
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    expect((await post(app, bot.id, secret, message(1))).statusCode).toBe(200);
    expect((await post(app, bot.id, secret, message(2))).statusCode).toBe(200);
    expect((await post(app, bot.id, secret, message(3))).statusCode).toBe(429);
  });

  // TASK-027 (reviewer TASK-024, п. 5): предел на бота считается после проверки секрета.
  // Иначе посторонний, знающий номер бота, выбрал бы его предел запросами без секрета,
  // и настоящие события Telegram получали бы 429.
  it('предел на бота: запросы с неверным секретом его не расходуют', async () => {
    const runtime = fakeBotsRuntime({ webhookByBot: { limit: 1, windowMs: 60_000 } });
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const wrong: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      wrong.push((await post(app, bot.id, 'wrong-secret', message(100 + i))).statusCode);
    }
    const missing = await post(app, bot.id, undefined, message(110));
    const first = await post(app, bot.id, secret, message(111));
    const second = await post(app, bot.id, secret, message(112));

    expect(wrong).toEqual([401, 401, 401]);
    expect(missing.statusCode).toBe(401);
    expect([first.statusCode, second.statusCode]).toEqual([200, 429]);
    expect((await updatesOf(bot.id)).map((row) => row.updateId)).toEqual([111]);
  });

  // TASK-027 (security TASK-024, п. 1): тело text/plain ограничено тем же пределом 256 КБ,
  // что и JSON, а не общим пределом Fastify в 1 МБ.
  it('тело text/plain больше 256 КБ: 413, ничего не записано', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, 'я'.repeat(300_000), {
      'content-type': 'text/plain',
    });

    expect(response.statusCode).toBe(413);
    expect(await updatesOf(bot.id)).toEqual([]);
  });

  it('тело text/plain до 256 КБ принимается как раньше (JSON внутри разбирается)', async () => {
    const runtime = fakeBotsRuntime();
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    const response = await post(app, bot.id, secret, message(7), {
      'content-type': 'text/plain',
    });

    expect(response.statusCode).toBe(200);
    expect((await updatesOf(bot.id)).map((row) => row.updateId)).toEqual([7]);
  });

  it('предел частоты по IP: 429 до базы', async () => {
    const runtime = fakeBotsRuntime({ webhookByIp: { limit: 1, windowMs: 60_000 } });
    const app = open(runtime);
    const { bot, secret } = await connectedBot(app, runtime);

    expect((await post(app, bot.id, secret, message(1))).statusCode).toBe(200);
    expect((await post(app, bot.id, secret, message(2))).statusCode).toBe(429);
  });

  it('текст сообщения и секрет не попадают в журнал', async () => {
    const runtime = fakeBotsRuntime();
    const logs = captureLogs();
    const app = open(runtime, logs);
    const { bot, secret } = await connectedBot(app, runtime);

    await post(app, bot.id, secret, message(11, 'секретный текст посетителя'));
    await post(app, bot.id, 'wrong', message(12, 'ещё текст'));

    expect(logs.text()).not.toContain('секретный текст');
    expect(logs.text()).not.toContain(secret);
  });
});
