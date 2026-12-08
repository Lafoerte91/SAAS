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

// TASK-024: фоновый разбор события (ТЗ 7.5, 7.6, 10). Telegram заменён заглушкой.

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

let domainCounter = 0;

// Владелец, активный бот, сайт, привязанный к боту.
async function setup(): Promise<Setup> {
  const runtime = fakeBotsRuntime();
  const logs = captureLogs();
  const app = botsApp(runtime, logs);
  opened.push(app);
  const owner = await newOwner(database);
  const token = newBotToken(runtime.platforms.telegram);
  const connected = await cabinetCall(app, 'POST', '/api/bots', owner, { token });
  const bot = clientBotSchema.parse(connected.json<{ bot: unknown }>().bot);
  domainCounter += 1;
  const siteResponse = await cabinetCall(app, 'POST', '/api/sites', owner, {
    domain: `worker${domainCounter}.ru`,
  });
  const site = siteSchema.parse(siteResponse.json<{ site: unknown }>().site);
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

let updateCounter = 1000;

// Событие через вебхук и его разбор (одна попытка задачи).
async function deliver(s: Setup, message: Record<string, unknown>, chatId = 555): Promise<void> {
  updateCounter += 1;
  const payload = {
    update_id: updateCounter,
    message: {
      message_id: 1,
      date: 1795693057,
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, is_bot: false, first_name: 'Анна' },
      ...message,
    },
  };
  await deliverRaw(s, payload);
}

async function deliverRaw(s: Setup, payload: unknown): Promise<void> {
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
  await runUpdateJob({ data: job?.data, retryCount: 0 }, s.deps);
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
      utmSource: 'yandex',
      expiresAt,
    })
    .returning({ id: visits.id });
  return row?.id ?? '';
}

async function chatsOf(botId: string) {
  return database.db.select().from(conversations).where(eq(conversations.clientBotId, botId));
}

async function messagesOf(conversationId: string) {
  const rows = await database.db
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId));
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

async function visitsOfChat(conversationId: string) {
  return database.db
    .select()
    .from(conversationVisits)
    .where(eq(conversationVisits.conversationId, conversationId));
}

const sends = (s: Setup) =>
  s.runtime.platforms.telegram.calls.filter((call) => call.method === 'sendText');

describe('сообщения посетителя', () => {
  it('текст: чат создаётся, сообщение сохраняется как есть, событие помечено', async () => {
    const s = await setup();

    await deliver(s, { text: '<script>alert(1)</script> есть доставка?' });

    const chats = await chatsOf(s.bot.id);
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({
      accountId: s.owner.accountId,
      platform: 'telegram',
      messengerUserId: '555',
      crmType: null,
      crmChatId: null,
    });
    const saved = await messagesOf(chats[0]?.id ?? '');
    expect(saved).toMatchObject([
      {
        direction: 'in',
        type: 'text',
        text: '<script>alert(1)</script> есть доставка?',
        fileRef: null,
      },
    ]);
    const [update] = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, s.bot.id));
    expect(update?.processedAt).not.toBeNull();
  });

  it('второе сообщение того же посетителя: тот же чат; другой посетитель: новый чат', async () => {
    const s = await setup();

    await deliver(s, { text: 'раз' });
    await deliver(s, { text: 'два' });
    await deliver(s, { text: 'другой' }, 777);

    const chats = await chatsOf(s.bot.id);
    expect(chats.map((chat) => chat.messengerUserId).sort()).toEqual(['555', '777']);
    const first = chats.find((chat) => chat.messengerUserId === '555');
    expect((await messagesOf(first?.id ?? '')).map((m) => m.text)).toEqual(['раз', 'два']);
  });

  it('фото, файл, голосовое: тип и file_id без скачивания; стикер строкой «[вложение: тип]»', async () => {
    const s = await setup();

    await deliver(s, {
      photo: [
        { file_id: 'p-small', file_unique_id: 'a', width: 1, height: 1 },
        { file_id: 'p-big', file_unique_id: 'b', width: 9, height: 9 },
      ],
      caption: 'фото',
    });
    await deliver(s, { document: { file_id: 'doc-1', file_unique_id: 'c' } });
    await deliver(s, { voice: { file_id: 'voice-1', file_unique_id: 'd', duration: 2 } });
    await deliver(s, { sticker: { file_id: 'st-1', file_unique_id: 'e' } });

    const [chat] = await chatsOf(s.bot.id);
    const saved = await messagesOf(chat?.id ?? '');
    expect(saved.map(({ type, text, fileRef }) => ({ type, text, fileRef }))).toEqual([
      { type: 'photo', text: 'фото', fileRef: 'p-big' },
      { type: 'document', text: null, fileRef: 'doc-1' },
      { type: 'voice', text: null, fileRef: 'voice-1' },
      { type: 'other', text: '[вложение: sticker]', fileRef: null },
    ]);
    expect(s.runtime.platforms.telegram.calls.some((call) => call.method === 'getBot')).toBe(true);
  });

  it('повтор задачи того же события: второго сообщения нет', async () => {
    const s = await setup();
    await deliver(s, { text: 'один раз' });
    const job = s.runtime.queue.sent.at(-1);

    await runUpdateJob({ data: job?.data, retryCount: 1 }, s.deps);

    const [chat] = await chatsOf(s.bot.id);
    expect(await messagesOf(chat?.id ?? '')).toHaveLength(1);
  });

  it('событие неизвестного вида (правка сообщения): помечено разобранным, чатов нет', async () => {
    const s = await setup();

    await deliverRaw(s, {
      update_id: 5,
      edited_message: { message_id: 1, date: 1, chat: { id: 1, type: 'private' }, text: 'x' },
    });

    expect(await chatsOf(s.bot.id)).toEqual([]);
    const [update] = await database.db
      .select()
      .from(platformUpdates)
      .where(eq(platformUpdates.botId, s.bot.id));
    expect(update?.processedAt).not.toBeNull();
  });
});

describe('/start и визит', () => {
  it('/start v_<код>: визит сайта этого бота привязан к чату, приветствие отправлено как текст', async () => {
    const s = await setup();
    const visitId = await newVisit(s.owner.accountId, s.siteId, 'AbCdEfGh12345678');
    await cabinetCall(s.app, 'PUT', `/api/bots/${s.bot.id}`, s.owner, {
      welcomeText: '<b>Здравствуйте!</b>',
    });

    await deliver(s, { text: '/start v_AbCdEfGh12345678' });

    const [chat] = await chatsOf(s.bot.id);
    expect((await visitsOfChat(chat?.id ?? '')).map((row) => row.visitId)).toEqual([visitId]);
    expect(sends(s)).toEqual([
      { method: 'sendText', token: s.token, chatId: '555', text: '<b>Здравствуйте!</b>' },
    ]);
    // TASK-025: строка /start со ссылкой на визит, затем приветствие.
    expect(await messagesOf(chat?.id ?? '')).toMatchObject([
      { direction: 'in', type: 'start', text: null, visitId },
      { direction: 'out', type: 'text', text: '<b>Здравствуйте!</b>', status: 'sent' },
    ]);
  });

  it('повторный приход с другим визитом: новая строка, история сохраняется; тот же визит не дублируется', async () => {
    const s = await setup();
    const first = await newVisit(s.owner.accountId, s.siteId, 'FirstVisit000001');
    const second = await newVisit(s.owner.accountId, s.siteId, 'SecondVisit00002');

    await deliver(s, { text: '/start v_FirstVisit000001' });
    await deliver(s, { text: '/start v_SecondVisit00002' });
    await deliver(s, { text: '/start v_SecondVisit00002' });

    const [chat] = await chatsOf(s.bot.id);
    expect((await visitsOfChat(chat?.id ?? '')).map((row) => row.visitId).sort()).toEqual(
      [first, second].sort(),
    );
  });

  it.each([
    ['без кода', '/start'],
    ['код без приставки v_', '/start AbCdEfGh12345678'],
    ['неверный код', '/start v_короткий'],
    ['код ссылки (l_), не визита', '/start l_AbCdEfGh12345678'],
    ['неизвестный код', '/start v_Unknown000000000'],
  ])('%s: чат «без источника», приветствие всё равно отправлено', async (_name, text) => {
    const s = await setup();
    await newVisit(s.owner.accountId, s.siteId, 'AbCdEfGh12345678');

    await deliver(s, { text });

    const [chat] = await chatsOf(s.bot.id);
    expect(chat).toBeDefined();
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
    expect(sends(s)).toHaveLength(1);
  });

  it('истёкший визит не привязывается', async () => {
    const s = await setup();
    await newVisit(s.owner.accountId, s.siteId, 'ExpiredVisit0001', new Date(Date.now() - 1000));

    await deliver(s, { text: '/start v_ExpiredVisit0001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
  });

  it('визит сайта, не привязанного к этому боту, не привязывается', async () => {
    const s = await setup();
    const other = await cabinetCall(s.app, 'POST', '/api/sites', s.owner, {
      domain: `unbound${domainCounter}.ru`,
    });
    const otherSite = siteSchema.parse(other.json<{ site: unknown }>().site);
    await newVisit(s.owner.accountId, otherSite.id, 'OtherSiteVisit01');

    await deliver(s, { text: '/start v_OtherSiteVisit01' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
  });

  it('код визита чужого аккаунта не привязывается, даже если такой же код есть', async () => {
    const s = await setup();
    const stranger = await setup();
    await newVisit(stranger.owner.accountId, stranger.siteId, 'SharedCode000001');

    await deliver(s, { text: '/start v_SharedCode000001' });

    const [chat] = await chatsOf(s.bot.id);
    expect(await visitsOfChat(chat?.id ?? '')).toEqual([]);
    const strangerLinks = await database.db
      .select()
      .from(conversationVisits)
      .where(eq(conversationVisits.accountId, stranger.owner.accountId));
    expect(strangerLinks).toEqual([]);
  });
});

describe('отправка приветствия: 429 и отозванный токен', () => {
  it('429: ожидание retry_after и повтор', async () => {
    const s = await setup();
    s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('rate_limited', { retryAfterSeconds: 35 }),
    ];

    await deliver(s, { text: '/start' });

    expect(s.sleeps).toEqual([35_000]);
    expect(sends(s)).toHaveLength(2);
    const [chat] = await chatsOf(s.bot.id);
    // TASK-025: строка /start и приветствие.
    expect(await messagesOf(chat?.id ?? '')).toHaveLength(2);
  });

  it('401 на отправке: бот disconnected, чат сохранён, задача не падает', async () => {
    const s = await setup();
    s.runtime.platforms.telegram.failures.sendText = [new PlatformError('unauthorized')];

    await deliver(s, { text: '/start' });

    const [row] = await database.db.select().from(clientBots).where(eq(clientBots.id, s.bot.id));
    expect(row?.status).toBe('disconnected');
    expect(await chatsOf(s.bot.id)).toHaveLength(1);
    expect(s.logs.text()).not.toContain(s.token.split(':')[1]);
  });

  it('отключённый бот: событие разбирается, приветствие не отправляется', async () => {
    const s = await setup();
    // Событие пришло до отключения: пишем его вебхуком, разбираем после отключения.
    updateCounter += 1;
    await s.app.inject({
      method: 'POST',
      url: `/api/webhooks/telegram/${s.bot.id}`,
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': s.secret },
      payload: JSON.stringify({
        update_id: updateCounter,
        message: {
          message_id: 1,
          date: 1,
          chat: { id: 9, type: 'private' },
          from: { id: 9, is_bot: false, first_name: 'А' },
          text: '/start',
        },
      }),
    });
    await cabinetCall(s.app, 'POST', `/api/bots/${s.bot.id}/disconnect`, s.owner);

    await runUpdateJob({ data: s.runtime.queue.sent.at(-1)?.data, retryCount: 0 }, s.deps);

    expect(await chatsOf(s.bot.id)).toHaveLength(1);
    expect(sends(s)).toEqual([]);
  });
});

describe('сбои разбора', () => {
  it('сбой: повтор (ошибка без подробностей), на 5-м повторе код сбоя у события и запись в журнал', async () => {
    const s = await setup();
    const broken = new FakeTelegram();
    broken.parseEvent = () => {
      throw new Error('сбой разбора');
    };
    const failing: UpdateWorkerDeps = { ...s.deps, platforms: { telegram: broken } };
    updateCounter += 1;
    await s.app.inject({
      method: 'POST',
      url: `/api/webhooks/telegram/${s.bot.id}`,
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': s.secret },
      payload: JSON.stringify({ update_id: updateCounter, message: {} }),
    });
    const data = s.runtime.queue.sent.at(-1)?.data;
    const updateRow = async () =>
      (
        await database.db
          .select()
          .from(platformUpdates)
          .where(
            and(eq(platformUpdates.botId, s.bot.id), eq(platformUpdates.updateId, updateCounter)),
          )
      )[0];

    await expect(runUpdateJob({ data, retryCount: 0 }, failing)).rejects.toThrow(
      'событие не разобрано',
    );
    expect((await updateRow())?.error).toBeNull();

    const last = runUpdateJob({ data, retryCount: 5 }, failing);
    await expect(last).rejects.toThrow('событие не разобрано');
    await last.catch((error: unknown) => {
      expect(error instanceof Error ? error.cause : 'нет').toBeUndefined();
    });
    expect((await updateRow())?.error).toBe('processing_failed');
    expect((await updateRow())?.processedAt).toBeNull();
    expect(s.logs.text()).toContain('повторов больше не будет');
  });

  it('данные задачи не той формы: в журнал, без повтора', async () => {
    const s = await setup();

    await expect(
      runUpdateJob({ data: { accountId: 'x', text: 'чужое' }, retryCount: 0 }, s.deps),
    ).resolves.toBeUndefined();
    expect(s.logs.text()).toContain('задача очереди не той формы');
  });
});
