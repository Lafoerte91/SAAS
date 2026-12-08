import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { clientBotSchema, siteSchema, type ClientBot } from '@saas/shared';
import {
  clientBots,
  conversations,
  conversationVisits,
  messages,
  platformUpdates,
  visits,
} from '../src/db/index.ts';
import {
  runUpdateJob,
  type UpdateWorkerDeps,
} from '../src/modules/conversations/process-update.ts';
import { PlatformError } from '../src/modules/platforms/platform.ts';
import { botsApp, cabinetCall, newOwner, type Person } from './helpers/bots-app.ts';
import {
  FakeTelegram,
  fakeBotsRuntime,
  newBotToken,
  type FakeBotsRuntime,
} from './helpers/fake-platform.ts';
import { captureLogs } from './helpers/log-capture.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-024, tester: фоновый разбор событий. Повтор задачи с /start, виды сообщений,
// /start с разными кодами, отправка приветствия с ошибками Telegram, повторы до 5 раз.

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

type Setup = {
  app: FastifyInstance;
  runtime: FakeBotsRuntime;
  owner: Person;
  bot: ClientBot;
  token: string;
  secret: string;
  siteId: string;
  sleeps: number[];
  deps: UpdateWorkerDeps;
  logs: ReturnType<typeof captureLogs>;
};

let counter = 0;

async function setup(): Promise<Setup> {
  const runtime = fakeBotsRuntime();
  const logs = captureLogs();
  const app = botsApp(runtime, logs);
  opened.push(app);
  const owner = await newOwner(database);
  const token = newBotToken(runtime.platforms.telegram);
  const connected = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
  const bot = clientBotSchema.parse(connected.json<{ bot: unknown }>().bot);
  counter += 1;
  const site = siteSchema.parse(
    (await cabinetCall(app, 'POST', '/api/sites', owner, { domain: `tw24-${counter}.ru` })).json<{
      site: unknown;
    }>().site,
  );
  await cabinetCall(app, 'PUT', `/api/bots/${bot.id}/sites`, owner, { siteIds: [site.id] });
  const sleeps: number[] = [];
  const deps: UpdateWorkerDeps = {
    platforms: runtime.platforms,
    cipher: runtime.cipher,
    log: app.log,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  const secret = runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
  return { app, runtime, owner, bot, token, secret, siteId: site.id, sleeps, deps, logs };
}

let updateCounter = 50_000;

// Событие через вебхук. Возвращает данные задачи (задачу не запускает).
async function receive(s: Setup, payload: Record<string, unknown>): Promise<unknown> {
  const before = s.runtime.queue.sent.length;
  const response = await s.app.inject({
    method: 'POST',
    url: `/api/webhooks/telegram/${s.bot.id}`,
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': s.secret },
    payload: JSON.stringify(payload),
  });
  expect(response.statusCode).toBe(200);
  const job = s.runtime.queue.sent[before];
  expect(job).toBeDefined();
  return job?.data;
}

function privateMessage(fields: Record<string, unknown>, chatId = 555) {
  updateCounter += 1;
  return {
    update_id: updateCounter,
    message: {
      message_id: 1,
      date: 1795693057,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, is_bot: false, first_name: 'Анна' },
      ...fields,
    },
  };
}

async function deliver(s: Setup, fields: Record<string, unknown>, chatId = 555) {
  const data = await receive(s, privateMessage(fields, chatId));
  await runUpdateJob({ data, retryCount: 0 }, s.deps);
  return data;
}

async function newVisit(
  accountId: string,
  siteId: string,
  code: string,
  expiresAt = new Date(Date.now() + 86_400_000),
): Promise<string> {
  const [row] = await database.db
    .insert(visits)
    .values({
      accountId,
      siteId,
      platform: 'telegram',
      code,
      pageUrl: 'https://site.ru/',
      expiresAt,
    })
    .returning({ id: visits.id });
  return row?.id ?? '';
}

const chatsOf = (botId: string) =>
  database.db.select().from(conversations).where(eq(conversations.clientBotId, botId));

async function messagesOf(conversationId: string) {
  const rows = await database.db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId));
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

const visitsOfChat = (conversationId: string) =>
  database.db
    .select()
    .from(conversationVisits)
    .where(eq(conversationVisits.conversationId, conversationId));

const sends = (s: Setup) =>
  s.runtime.platforms.telegram.calls.filter((call) => call.method === 'sendText');

async function botStatus(botId: string) {
  const [row] = await database.db.select().from(clientBots).where(eq(clientBots.id, botId));
  return row?.status;
}

describe('повтор задачи с /start (рекомендация reviewer 3)', () => {
  it('повтор той же задачи: приветствие второй раз не уходит, сообщений и визитов не больше', async () => {
    const s = await setup();
    const visitId = await newVisit(s.owner.accountId, s.siteId, 'RepeatJob0000001');
    const data = await deliver(s, { text: '/start v_RepeatJob0000001' });
    const [chat] = await chatsOf(s.bot.id);

    for (let retry = 1; retry <= 5; retry += 1) {
      await runUpdateJob({ data, retryCount: retry }, s.deps);
    }

    expect(sends(s)).toHaveLength(1);
    expect(await chatsOf(s.bot.id)).toHaveLength(1);
    // TASK-025: строка /start и приветствие.
    expect(await messagesOf(chat?.id ?? '')).toHaveLength(2);
    expect((await visitsOfChat(chat?.id ?? '')).map((row) => row.visitId)).toEqual([visitId]);
  });

  it('две задачи одного события одновременно: приветствие одно', async () => {
    const s = await setup();
    const data = await receive(s, privateMessage({ text: '/start' }));

    await Promise.all([
      runUpdateJob({ data, retryCount: 0 }, s.deps),
      runUpdateJob({ data, retryCount: 0 }, s.deps),
    ]);

    expect(sends(s)).toHaveLength(1);
    const [chat] = await chatsOf(s.bot.id);
    // TASK-025: строка /start и приветствие.
    expect(await messagesOf(chat?.id ?? '')).toHaveLength(2);
  });

  it('Telegram повторил то же событие вебхуком после разбора: второго приветствия нет', async () => {
    const s = await setup();
    const payload = privateMessage({ text: '/start' });
    const data = await receive(s, payload);
    await runUpdateJob({ data, retryCount: 0 }, s.deps);
    const before = s.runtime.queue.sent.length;

    const again = await s.app.inject({
      method: 'POST',
      url: `/api/webhooks/telegram/${s.bot.id}`,
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': s.secret,
      },
      payload: JSON.stringify(payload),
    });

    expect(again.statusCode).toBe(200);
    expect(s.runtime.queue.sent).toHaveLength(before);
    expect(sends(s)).toHaveLength(1);
  });
});

describe('разбор: виды сообщений в базе', () => {
  it('очень длинный текст, эмодзи и <script>: в messages как есть', async () => {
    const s = await setup();
    const long = 'ж'.repeat(4096);
    const emoji = 'Здравствуйте 👋🏽👨‍👩‍👧 你好';
    const script = '<script>alert(1)</script><img src=x onerror=alert(2)>';

    await deliver(s, { text: long });
    await deliver(s, { text: emoji });
    await deliver(s, { text: script });

    const [chat] = await chatsOf(s.bot.id);
    expect((await messagesOf(chat?.id ?? '')).map((row) => row.text)).toEqual([
      long,
      emoji,
      script,
    ]);
  });

  it('видео, контакт, геоточка: «[вложение: тип]» без file_id', async () => {
    const s = await setup();

    await deliver(s, { video: { file_id: 'vid', file_unique_id: 'v' } });
    await deliver(s, { contact: { phone_number: '+70000000000', first_name: 'А' } });
    await deliver(s, { location: { latitude: 55.7, longitude: 37.6 } });

    const [chat] = await chatsOf(s.bot.id);
    expect(
      (await messagesOf(chat?.id ?? '')).map(({ type, text, fileRef }) => ({
        type,
        text,
        fileRef,
      })),
    ).toEqual([
      { type: 'other', text: '[вложение: video]', fileRef: null },
      { type: 'other', text: '[вложение: contact]', fileRef: null },
      { type: 'other', text: '[вложение: location]', fileRef: null },
    ]);
  });

  it('файл с подписью: подпись в тексте, file_id в ссылке', async () => {
    const s = await setup();

    await deliver(s, { document: { file_id: 'doc-x', file_unique_id: 'd' }, caption: 'счёт' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await messagesOf(chat?.id ?? '')).toMatchObject([
      { direction: 'in', type: 'document', text: 'счёт', fileRef: 'doc-x' },
    ]);
  });

  it.each([
    [
      'группа',
      { text: 'x', chat: { id: -1, type: 'group', title: 'G' }, from: { id: 1, is_bot: false } },
    ],
    [
      'супергруппа',
      {
        text: 'x',
        chat: { id: -2, type: 'supergroup', title: 'S' },
        from: { id: 1, is_bot: false },
      },
    ],
    ['канал', { text: 'x', chat: { id: -3, type: 'channel', title: 'C' } }],
    ['сообщение от бота', { text: 'x', from: { id: 9, is_bot: true, first_name: 'B' } }],
  ])('%s: чата нет, сообщения нет, приветствия нет, событие разобрано', async (_n, fields) => {
    const s = await setup();

    await deliver(s, fields);

    expect(await chatsOf(s.bot.id)).toEqual([]);
    expect(sends(s)).toEqual([]);
    const rows = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, s.bot.id));
    expect(rows.every((row) => row.processedAt !== null)).toBe(true);
  });

  it.each([
    ['channel_post', 'channel_post'],
    ['edited_message', 'edited_message'],
    ['неизвестный тип', 'brand_new_update'],
  ])('событие %s: чата нет, событие разобрано без ошибки', async (_n, key) => {
    const s = await setup();
    updateCounter += 1;
    const data = await receive(s, {
      update_id: updateCounter,
      [key]: {
        message_id: 1,
        date: 1,
        chat: { id: 555, type: 'private' },
        from: { id: 555, is_bot: false },
        text: '/start',
      },
    });

    await runUpdateJob({ data, retryCount: 0 }, s.deps);

    expect(await chatsOf(s.bot.id)).toEqual([]);
    expect(sends(s)).toEqual([]);
    const [row] = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, s.bot.id));
    expect(row?.processedAt).not.toBeNull();
    expect(row?.error).toBeNull();
  });
});

describe('/start с разными кодами', () => {
  it.each([
    ['v_ с мусором', '/start v_<script>alert(1)</script>'],
    ['v_ очень длинный', `/start v_${'A'.repeat(5000)}`],
    ['v_ пустой', '/start v_'],
    ['v_ с SQL', "/start v_' OR '1'='1"],
    ['код с пробелами', '/start v_AbCd EfGh 1234 5678'],
    ['два параметра', '/start v_Garbage000000001 v_Garbage000000002'],
  ])('%s: чат «без источника», приветствие уходит, сбоя нет', async (_n, text) => {
    const s = await setup();
    await newVisit(s.owner.accountId, s.siteId, 'Garbage000000001');

    await deliver(s, { text });

    const [chat] = await chatsOf(s.bot.id);
    expect(chat).toBeDefined();
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
    expect(sends(s)).toHaveLength(1);
    const [row] = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, s.bot.id));
    expect(row?.error).toBeNull();
  });

  it('верный код: визит привязан, у визита тот же аккаунт', async () => {
    const s = await setup();
    const visitId = await newVisit(s.owner.accountId, s.siteId, 'GoodCode00000001');

    await deliver(s, { text: '/start v_GoodCode00000001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toMatchObject([
      { visitId, accountId: s.owner.accountId },
    ]);
  });

  it('код в другом регистре: визит не находится', async () => {
    const s = await setup();
    await newVisit(s.owner.accountId, s.siteId, 'CaseCode00000001');

    await deliver(s, { text: '/start v_casecode00000001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
  });

  it('визит истекает ровно сейчас (в прошлом на 1 мс): не привязывается', async () => {
    const s = await setup();
    await newVisit(s.owner.accountId, s.siteId, 'EdgeExpiry000001', new Date(Date.now() - 1));

    await deliver(s, { text: '/start v_EdgeExpiry000001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
  });

  it('сайт визита отвязали от бота до /start: визит не привязывается', async () => {
    const s = await setup();
    await newVisit(s.owner.accountId, s.siteId, 'Unlinked00000001');
    await cabinetCall(s.app, 'PUT', `/api/bots/${s.bot.id}/sites`, s.owner, { siteIds: [] });

    await deliver(s, { text: '/start v_Unlinked00000001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
  });

  it('сайт визита привязан к другому боту того же аккаунта: не привязывается к этому', async () => {
    const s = await setup();
    const otherToken = newBotToken(s.runtime.platforms.telegram);
    const other = clientBotSchema.parse(
      (await cabinetCall(s.app, 'POST', '/api/bots', s.owner, { token: otherToken })).json<{
        bot: unknown;
      }>().bot,
    );
    await cabinetCall(s.app, 'PUT', `/api/bots/${other.id}/sites`, s.owner, {
      siteIds: [s.siteId],
    });
    await newVisit(s.owner.accountId, s.siteId, 'MovedSite0000001');

    await deliver(s, { text: '/start v_MovedSite0000001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
  });

  it('код чужого аккаунта (уникальный, есть только там): не привязывается', async () => {
    const s = await setup();
    const stranger = await setup();
    await newVisit(stranger.owner.accountId, stranger.siteId, 'OnlyForeign00001');

    await deliver(s, { text: '/start v_OnlyForeign00001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
    expect(
      await database.db
        .select()
        .from(conversationVisits)
        .where(eq(conversationVisits.accountId, stranger.owner.accountId)),
    ).toEqual([]);
  });

  it('повторный /start: другой визит добавляет строку, тот же визит не дублирует, приветствие каждый раз', async () => {
    const s = await setup();
    const first = await newVisit(s.owner.accountId, s.siteId, 'Again00000000001');
    const second = await newVisit(s.owner.accountId, s.siteId, 'Again00000000002');

    await deliver(s, { text: '/start v_Again00000000001' });
    await deliver(s, { text: '/start v_Again00000000001' });
    await deliver(s, { text: '/start v_Again00000000002' });
    await deliver(s, { text: '/start' });

    const chats = await chatsOf(s.bot.id);
    expect(chats).toHaveLength(1);
    const links = await visitsOfChat(chats[0]?.id ?? '');
    expect(links.map((row) => row.visitId).sort()).toEqual([first, second].sort());
    expect(sends(s)).toHaveLength(4);
  });

  it('два посетителя по одной ссылке визита: визит у каждого чата свой', async () => {
    const s = await setup();
    const visitId = await newVisit(s.owner.accountId, s.siteId, 'SharedLink000001');

    await deliver(s, { text: '/start v_SharedLink000001' }, 111);
    await deliver(s, { text: '/start v_SharedLink000001' }, 222);

    const chats = await chatsOf(s.bot.id);
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect((await visitsOfChat(chat.id)).map((row) => row.visitId)).toEqual([visitId]);
    }
  });
});

describe('отправка приветствия: ошибки Telegram', () => {
  it('429 с retry_after: ждёт указанное время, повтор проходит, ответ записан', async () => {
    const s = await setup();
    s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('rate_limited', { retryAfterSeconds: 2 }),
      new PlatformError('rate_limited', { retryAfterSeconds: 7 }),
    ];

    await deliver(s, { text: '/start' });

    expect(s.sleeps).toEqual([2000, 7000]);
    expect(sends(s)).toHaveLength(3);
    const [chat] = await chatsOf(s.bot.id);
    // TASK-025: строка /start, затем приветствие.
    expect(await messagesOf(chat?.id ?? '')).toMatchObject([
      { direction: 'in', type: 'start' },
      { direction: 'out' },
    ]);
    expect(await botStatus(s.bot.id)).toBe('active');
  });

  it('429 дольше минуты: не ждёт, бот активен, исходящего сообщения нет, задача не падает', async () => {
    const s = await setup();
    s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('rate_limited', { retryAfterSeconds: 3600 }),
    ];

    await deliver(s, { text: '/start' });

    expect(s.sleeps).toEqual([]);
    expect(await botStatus(s.bot.id)).toBe('active');
    const [chat] = await chatsOf(s.bot.id);
    // TASK-025: только строка /start, исходящего нет.
    expect(await messagesOf(chat?.id ?? '')).toMatchObject([{ direction: 'in', type: 'start' }]);
  });

  it('401: бот disconnected, кнопка Telegram пропадает из настроек виджета', async () => {
    const s = await setup();
    const [site] = (await cabinetCall(s.app, 'GET', '/api/sites', s.owner)).json<{
      sites: { id: string; siteKey: string; domain: string }[];
    }>().sites;
    s.runtime.platforms.telegram.failures.sendText = [new PlatformError('unauthorized')];

    await deliver(s, { text: '/start' });

    expect(await botStatus(s.bot.id)).toBe('disconnected');
    const settings = await s.app.inject({
      method: 'GET',
      url: `/api/widget/${site?.siteKey ?? ''}/settings`,
      headers: { origin: `https://${site?.domain ?? ''}` },
    });
    expect(settings.json<{ messengers: unknown[] }>().messengers).toEqual([]);
  });

  it('посетитель заблокировал бота (403 rejected): бот остаётся активным, в журнал без токена', async () => {
    const s = await setup();
    s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('rejected', { errorCode: 403 }),
    ];

    await deliver(s, { text: '/start' });

    expect(await botStatus(s.bot.id)).toBe('active');
    expect(s.logs.text()).toContain('приветствие не отправлено');
    expect(s.logs.text()).not.toContain(s.token.split(':')[1]);
  });

  it('токен в базе испорчен (не расшифровывается): бот disconnected, без отправки', async () => {
    const s = await setup();
    await database.db
      .update(clientBots)
      .set({ tokenEncrypted: 'v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAA' })
      .where(eq(clientBots.id, s.bot.id));

    await deliver(s, { text: '/start' });

    expect(sends(s)).toEqual([]);
    expect(await botStatus(s.bot.id)).toBe('disconnected');
  });

  it('сеть недоступна: бот активен, событие разобрано, задача не падает', async () => {
    const s = await setup();
    s.runtime.platforms.telegram.failures.sendText = [new PlatformError('unavailable')];

    await deliver(s, { text: '/start' });

    expect(await botStatus(s.bot.id)).toBe('active');
    const [row] = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, s.bot.id));
    expect(row?.processedAt).not.toBeNull();
  });
});

describe('повторы задачи до 5 раз', () => {
  it('сбои на попытках 0-4: кода сбоя нет; на 5-м повторе код processing_failed', async () => {
    const s = await setup();
    const broken = new FakeTelegram();
    broken.parseEvent = () => {
      throw new Error(`сбой с токеном ${s.token}`);
    };
    const failing: UpdateWorkerDeps = { ...s.deps, platforms: { telegram: broken } };
    const data = await receive(s, privateMessage({ text: 'x' }));
    const row = async () =>
      (
        await database.db
          .select()
          .from(platformUpdates)
          .where(and(eq(platformUpdates.botId, s.bot.id)))
      )[0];

    for (let retry = 0; retry < 5; retry += 1) {
      await expect(runUpdateJob({ data, retryCount: retry }, failing)).rejects.toThrow(
        'событие не разобрано',
      );
      expect((await row())?.error, `повтор ${retry}`).toBeNull();
    }
    const last = await runUpdateJob({ data, retryCount: 5 }, failing).catch(
      (error: unknown) => error,
    );

    expect(last).toBeInstanceOf(Error);
    expect(String(last)).not.toContain(s.token.split(':')[1]);
    expect((await row())?.error).toBe('processing_failed');
    expect(await chatsOf(s.bot.id)).toEqual([]);
  });

  it('после сбоя повтор с исправленным разбором проходит: событие разобрано, код сбоя снят', async () => {
    const s = await setup();
    const broken = new FakeTelegram();
    broken.parseEvent = () => {
      throw new Error('временный сбой');
    };
    const data = await receive(s, privateMessage({ text: 'со второго раза' }));
    await expect(
      runUpdateJob({ data, retryCount: 0 }, { ...s.deps, platforms: { telegram: broken } }),
    ).rejects.toThrow();

    await runUpdateJob({ data, retryCount: 1 }, s.deps);

    const [chat] = await chatsOf(s.bot.id);
    expect((await messagesOf(chat?.id ?? '')).map((m) => m.text)).toEqual(['со второго раза']);
  });

  it('данные задачи с чужим аккаунтом: события не находит, ничего не создаёт', async () => {
    const s = await setup();
    const stranger = await setup();
    const data = (await receive(s, privateMessage({ text: 'чужое' }))) as {
      platformUpdateId: string;
    };

    await runUpdateJob(
      {
        data: { accountId: stranger.owner.accountId, platformUpdateId: data.platformUpdateId },
        retryCount: 0,
      },
      stranger.deps,
    );

    expect(await chatsOf(s.bot.id)).toEqual([]);
    const [row] = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.id, data.platformUpdateId));
    expect(row?.processedAt).toBeNull();
  });
});
