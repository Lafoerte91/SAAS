import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  chatDetailResponseSchema,
  chatListResponseSchema,
  chatMessageResponseSchema,
  chatMessagesResponseSchema,
  type ChatSummary,
} from '@saas/shared';
import { clientBots, conversations, messages } from '../src/db/index.ts';
import { REPLY_MESSAGES_QUEUE } from '../src/queue.ts';
import { botsApp, cabinetCall, newMemberOf, newOwner, type Person } from './helpers/bots-app.ts';
import { chatSetup, deliver, newVisit, type ChatSetup } from './helpers/chat-fixtures.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-025: чаты в кабинете (список, чат, история, ответ, отметка просмотра).
// Telegram заменён заглушкой, очередь в памяти.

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

const setup = (limits = {}) => chatSetup(opened, database, limits);

async function listChats(s: ChatSetup, person: Person = s.owner, query = '') {
  const response = await cabinetCall(s.app, 'GET', `/api/chats${query}`, person);
  expect(response.statusCode, response.body).toBe(200);
  return chatListResponseSchema.parse(response.json());
}

async function onlyChat(s: ChatSetup): Promise<ChatSummary> {
  const { chats } = await listChats(s);
  expect(chats).toHaveLength(1);
  const [chat] = chats;
  if (chat === undefined) {
    throw new Error('чата нет');
  }
  return chat;
}

async function history(s: ChatSetup, chatId: string, query = '') {
  const response = await cabinetCall(
    s.app,
    'GET',
    `/api/chats/${chatId}/messages${query}`,
    s.owner,
  );
  expect(response.statusCode, response.body).toBe(200);
  return chatMessagesResponseSchema.parse(response.json());
}

let keyCounter = 0;
function newKey(): string {
  keyCounter += 1;
  return `key${String(keyCounter).padStart(13, '0')}`;
}

function reply(s: ChatSetup, chatId: string, text: string, clientKey = newKey(), person = s.owner) {
  return cabinetCall(s.app, 'POST', `/api/chats/${chatId}/messages`, person, { text, clientKey });
}

describe('список чатов', () => {
  it('пустой аккаунт: пусто, страниц дальше нет', async () => {
    const s = await setup();

    expect(await listChats(s)).toEqual({ chats: [], nextCursor: null });
  });

  it('у чата мессенджер, бот, собеседник, последнее сообщение, визит и «непрочитано»', async () => {
    const s = await setup();
    await newVisit(database, s, 'ListVisit0000001', {
      utmSource: 'yandex',
      referrer: 'https://ya.ru/',
    });

    await deliver(s, { text: '/start v_ListVisit0000001' }, 555, {
      first_name: 'Анна',
      last_name: 'Ли',
      username: 'anna_li',
    });
    await deliver(s, { text: 'Сколько стоит доставка?' }, 555, {
      first_name: 'Анна',
      last_name: 'Ли',
      username: 'anna_li',
    });

    const chat = await onlyChat(s);
    expect(chat).toMatchObject({
      platform: 'telegram',
      botUsername: s.bot.username,
      visitorName: 'Анна Ли',
      visitorUsername: 'anna_li',
      hasUnread: true,
      lastMessage: { direction: 'in', type: 'text', text: 'Сколько стоит доставка?' },
      lastVisit: { siteDomain: s.siteDomain, utmSource: 'yandex', referrer: 'https://ya.ru/' },
    });
  });

  it('чат без визита: lastVisit null («без источника»)', async () => {
    const s = await setup();

    await deliver(s, { text: 'Сам нашёл бота' });

    expect((await onlyChat(s)).lastVisit).toBeNull();
  });

  it('сортировка по последнему сообщению: новые сверху', async () => {
    const s = await setup();
    await deliver(s, { text: 'первый' }, 1);
    await deliver(s, { text: 'второй' }, 2);
    await deliver(s, { text: 'первый снова' }, 1);

    const { chats } = await listChats(s);

    expect(chats.map((chat) => chat.lastMessage?.text)).toEqual(['первый снова', 'второй']);
  });

  it('длинный текст в списке обрезан, в истории целиком', async () => {
    const s = await setup();
    const text = 'я'.repeat(1000);
    await deliver(s, { text });

    const chat = await onlyChat(s);
    expect(chat.lastMessage?.text?.length).toBeLessThan(300);
    expect((await history(s, chat.id)).messages[0]?.text).toBe(text);
  });

  it('постранично: 30 на странице, курсор, без повторов и пропусков при одинаковом времени', async () => {
    const s = await setup();
    // Чаты одним запросом: у всех одинаковое время последнего сообщения.
    const at = new Date('2026-12-01T10:00:00.000Z');
    await database.db.insert(conversations).values(
      Array.from({ length: 35 }, (_, index) => ({
        accountId: s.owner.accountId,
        clientBotId: s.bot.id,
        platform: 'telegram' as const,
        messengerUserId: String(1000 + index),
        lastMessageAt: at,
      })),
    );

    const first = await listChats(s);
    expect(first.chats).toHaveLength(30);
    expect(first.nextCursor).not.toBeNull();
    const second = await listChats(s, s.owner, `?cursor=${first.nextCursor ?? ''}`);
    expect(second.chats).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    const ids = [...first.chats, ...second.chats].map((chat) => chat.id);
    expect(new Set(ids).size).toBe(35);
  });

  it.each(['abc', '1_not-a-uuid', `-5_${'1'.repeat(36)}`])(
    'неверный курсор %s: 400',
    async (cursor) => {
      const s = await setup();

      const response = await cabinetCall(s.app, 'GET', `/api/chats?cursor=${cursor}`, s.owner);

      expect(response.statusCode).toBe(400);
    },
  );
});

describe('чат и история', () => {
  it('все визиты чата с полями, новые первыми; строка /start со ссылкой на визит', async () => {
    const s = await setup();
    const first = await newVisit(database, s, 'FirstVisit000001', {
      landingUrl: 'https://site.ru/',
      pageUrl: 'https://site.ru/price',
      referrer: 'https://ya.ru/search?q=<script>',
      utmSource: 'yandex',
      utmMedium: 'cpc',
      utmCampaign: 'зима',
      utmContent: 'баннер',
      utmTerm: 'доставка',
      yclid: '777',
      clientIdYm: '1700000000123456789',
    });
    const second = await newVisit(database, s, 'SecondVisit00002');
    await deliver(s, { text: '/start v_FirstVisit000001' });
    await deliver(s, { text: '/start v_SecondVisit00002' });
    const chat = await onlyChat(s);

    const response = await cabinetCall(s.app, 'GET', `/api/chats/${chat.id}`, s.owner);

    expect(response.statusCode).toBe(200);
    const detail = chatDetailResponseSchema.parse(response.json());
    expect(detail.botActive).toBe(true);
    expect(detail.visits.map((visit) => visit.id)).toEqual([second, first]);
    expect(detail.visits[1]).toMatchObject({
      siteDomain: s.siteDomain,
      landingUrl: 'https://site.ru/',
      pageUrl: 'https://site.ru/price',
      referrer: 'https://ya.ru/search?q=<script>',
      utmSource: 'yandex',
      utmMedium: 'cpc',
      utmCampaign: 'зима',
      utmContent: 'баннер',
      utmTerm: 'доставка',
      yclid: '777',
      clientId: '1700000000123456789',
    });
    const starts = (await history(s, chat.id)).messages.filter((m) => m.type === 'start');
    expect(starts.map((m) => m.visitId)).toEqual([second, first]);
  });

  it('/start без кода: строка /start без визита, у чата визитов нет', async () => {
    const s = await setup();
    await deliver(s, { text: '/start' });
    const chat = await onlyChat(s);

    const detail = chatDetailResponseSchema.parse(
      (await cabinetCall(s.app, 'GET', `/api/chats/${chat.id}`, s.owner)).json(),
    );

    expect(detail.visits).toEqual([]);
    const messagesOfChat = (await history(s, chat.id)).messages;
    // Новые первыми: приветствие бота, затем строка /start.
    expect(messagesOfChat.map((m) => [m.direction, m.type, m.visitId])).toEqual([
      ['out', 'text', null],
      ['in', 'start', null],
    ]);
    expect(messagesOfChat[0]).toMatchObject({ status: 'sent', error: null });
  });

  it('вложения: тип, подпись и имя файла', async () => {
    const s = await setup();
    await deliver(s, { photo: [{ file_id: 'p', file_unique_id: 'p', width: 1, height: 1 }] });
    await deliver(s, {
      document: { file_id: 'd', file_unique_id: 'd', file_name: 'прайс.pdf' },
      caption: 'вот',
    });
    await deliver(s, { voice: { file_id: 'v', file_unique_id: 'v', duration: 1 } });
    const chat = await onlyChat(s);

    const result = (await history(s, chat.id)).messages.map(({ type, text, fileName }) => ({
      type,
      text,
      fileName,
    }));

    expect(result).toEqual([
      { type: 'voice', text: null, fileName: null },
      { type: 'document', text: 'вот', fileName: 'прайс.pdf' },
      { type: 'photo', text: null, fileName: null },
    ]);
    // Ссылки на файл Telegram (file_id) в ответе нет.
    expect(JSON.stringify(await history(s, chat.id))).not.toContain('"p"');
  });

  it('история постранично: 50 на странице, от новых к старым', async () => {
    const s = await setup();
    await deliver(s, { text: 'первое' });
    const chat = await onlyChat(s);
    const at = new Date('2026-12-01T10:00:00.000Z');
    await database.db.insert(messages).values(
      Array.from({ length: 60 }, (_, index) => ({
        accountId: s.owner.accountId,
        conversationId: chat.id,
        direction: 'in' as const,
        type: 'text' as const,
        text: `старое ${index}`,
        createdAt: at,
      })),
    );

    const first = await history(s, chat.id);
    expect(first.messages).toHaveLength(50);
    expect(first.messages[0]?.text).toBe('первое');
    const second = await history(s, chat.id, `?cursor=${first.nextCursor ?? ''}`);
    expect(second.messages).toHaveLength(11);
    expect(second.nextCursor).toBeNull();
    const all = [...first.messages, ...second.messages].map((m) => m.id);
    expect(new Set(all).size).toBe(61);
  });

  it('отметка просмотра: после неё «непрочитано» снято, новое входящее ставит снова', async () => {
    const s = await setup();
    await deliver(s, { text: 'раз' });
    const chat = await onlyChat(s);

    const read = await cabinetCall(s.app, 'POST', `/api/chats/${chat.id}/read`, s.owner);
    expect(read.statusCode).toBe(204);
    expect((await onlyChat(s)).hasUnread).toBe(false);

    await deliver(s, { text: 'два' });
    expect((await onlyChat(s)).hasUnread).toBe(true);
  });
});

describe('ответ из кабинета', () => {
  it('сообщение сохраняется как out «отправляется», в очередь уходят только номера', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);

    const response = await reply(s, chat.id, '  <b>Ответ</b> менеджера ');

    expect(response.statusCode, response.body).toBe(201);
    const { message } = chatMessageResponseSchema.parse(response.json());
    expect(message).toMatchObject({
      direction: 'out',
      type: 'text',
      text: '<b>Ответ</b> менеджера',
      status: 'sending',
      error: null,
    });
    const jobs = s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE);
    expect(jobs).toEqual([
      { name: REPLY_MESSAGES_QUEUE, data: { accountId: s.owner.accountId, messageId: message.id } },
    ]);
    const list = await onlyChat(s);
    expect(list.lastMessage?.id).toBe(message.id);
  });

  it('повтор с тем же ключом: то же сообщение, второй задачи нет', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    const key = newKey();

    const first = await reply(s, chat.id, 'Ответ', key);
    const second = await reply(s, chat.id, 'Ответ', key);

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(chatMessageResponseSchema.parse(second.json()).message.id).toBe(
      chatMessageResponseSchema.parse(first.json()).message.id,
    );
    const outgoing = (await history(s, chat.id)).messages.filter((m) => m.direction === 'out');
    expect(outgoing).toHaveLength(1);
    expect(s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE)).toHaveLength(1);
  });

  it('сотрудник (member) тоже отвечает и читает чаты', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    const member = await newMemberOf(database, s.owner);

    expect((await listChats(s, member)).chats).toHaveLength(1);
    expect((await reply(s, chat.id, 'Ответ', newKey(), member)).statusCode).toBe(201);
  });

  it.each([
    ['пустой', '   '],
    ['длиннее 4096', 'я'.repeat(4097)],
  ])('текст %s: 400, сообщения нет', async (_name, text) => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);

    const response = await reply(s, chat.id, text);

    expect(response.statusCode).toBe(400);
    expect((await history(s, chat.id)).messages).toHaveLength(1);
  });

  it('ровно 4096 символов принимается', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);

    expect((await reply(s, chat.id, 'я'.repeat(4096))).statusCode).toBe(201);
  });

  // TASK-027 (reviewer TASK-025, п. 4): повтор с тем же ключом это тот же ответ, а не новый.
  it('повтор с тем же ключом не расходует предел ответов и отдаёт уже созданное', async () => {
    const s = await setup({ repliesPerAccount: { limit: 1, windowMs: 60_000 } });
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    const key = newKey();

    const first = await reply(s, chat.id, 'Ответ', key);
    const repeats = [];
    for (let i = 0; i < 3; i += 1) {
      repeats.push(await reply(s, chat.id, 'Ответ', key));
    }
    const other = await reply(s, chat.id, 'Другой ответ');

    expect(first.statusCode).toBe(201);
    const created = chatMessageResponseSchema.parse(first.json()).message;
    expect(repeats.map((response) => response.statusCode)).toEqual([200, 200, 200]);
    for (const response of repeats) {
      expect(chatMessageResponseSchema.parse(response.json()).message.id).toBe(created.id);
    }
    expect(other.statusCode).toBe(429);
    expect(s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE)).toHaveLength(1);
  });

  it('повтор с тем же ключом при отключённом боте: 200 и уже созданное сообщение', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    const key = newKey();
    const first = await reply(s, chat.id, 'Ответ', key);
    await database.db
      .update(clientBots)
      .set({ status: 'disconnected' })
      .where(eq(clientBots.id, s.bot.id));

    const repeat = await reply(s, chat.id, 'Ответ', key);
    const fresh = await reply(s, chat.id, 'Новый ответ');

    expect(repeat.statusCode).toBe(200);
    expect(chatMessageResponseSchema.parse(repeat.json()).message.id).toBe(
      chatMessageResponseSchema.parse(first.json()).message.id,
    );
    expect(fresh.statusCode).toBe(409);
  });

  it('отключённый бот: 409 bot_disconnected, сообщения и задачи нет', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    await database.db
      .update(clientBots)
      .set({ status: 'disconnected' })
      .where(eq(clientBots.id, s.bot.id));

    const response = await reply(s, chat.id, 'Ответ');

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'bot_disconnected' });
    expect(s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE)).toEqual([]);
    const detail = chatDetailResponseSchema.parse(
      (await cabinetCall(s.app, 'GET', `/api/chats/${chat.id}`, s.owner)).json(),
    );
    expect(detail.botActive).toBe(false);
  });

  it('боты выключены на сервере: чтение работает, ответ 503 bots_disabled', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    const plain = botsApp(undefined);
    opened.push(plain);

    expect((await cabinetCall(plain, 'GET', '/api/chats', s.owner)).statusCode).toBe(200);
    const response = await cabinetCall(plain, 'POST', `/api/chats/${chat.id}/messages`, s.owner, {
      text: 'Ответ',
      clientKey: newKey(),
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'bots_disabled' });
  });

  it('предел частоты ответов на аккаунт: 429', async () => {
    const s = await setup({ repliesPerAccount: { limit: 2, windowMs: 60_000 } });
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);

    expect((await reply(s, chat.id, 'раз')).statusCode).toBe(201);
    expect((await reply(s, chat.id, 'два')).statusCode).toBe(201);
    const third = await reply(s, chat.id, 'три');

    expect(third.statusCode).toBe(429);
    expect(third.json()).toEqual({ error: 'too_many_requests' });
  });

  it('очередь недоступна: сообщение сразу «ошибка», ответ всё равно 201', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    s.runtime.queue.failNext = true;

    const response = await reply(s, chat.id, 'Ответ');

    expect(response.statusCode).toBe(201);
    expect(chatMessageResponseSchema.parse(response.json()).message).toMatchObject({
      status: 'failed',
      error: 'failed',
    });
  });
});

describe('доступ: сессия, чужой аккаунт, Origin', () => {
  const routes = (chatId: string) =>
    [
      ['GET', '/api/chats'],
      ['GET', `/api/chats/${chatId}`],
      ['GET', `/api/chats/${chatId}/messages`],
      ['POST', `/api/chats/${chatId}/messages`],
      ['POST', `/api/chats/${chatId}/read`],
    ] as const;

  it('без сессии: 401 на каждом адресе', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);

    for (const [method, url] of routes(chat.id)) {
      const response = await s.app.inject({
        method,
        url,
        headers: method === 'POST' ? { origin: 'https://cabinet.example.test' } : {},
        ...(method === 'POST' ? { payload: { text: 'x', clientKey: newKey() } } : {}),
      });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('чужой аккаунт: список пуст, чат, история, ответ и отметка 404; данных не меняет', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);
    const stranger = await newOwner(database);

    expect((await listChats(s, stranger)).chats).toEqual([]);
    for (const [method, url] of routes(chat.id).slice(1)) {
      const response = await cabinetCall(
        s.app,
        method,
        url,
        stranger,
        method === 'POST' && url.endsWith('/messages')
          ? { text: 'x', clientKey: newKey() }
          : undefined,
      );
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
    expect(s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE)).toEqual([]);
    expect((await onlyChat(s)).hasUnread).toBe(true);
    expect((await history(s, chat.id)).messages).toHaveLength(1);
  });

  it('номер чата не UUID: 404', async () => {
    const s = await setup();

    const response = await cabinetCall(s.app, 'GET', '/api/chats/not-a-uuid', s.owner);

    expect(response.statusCode).toBe(404);
  });

  it('изменяющие запросы без Origin и с чужим Origin: 403', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' });
    const chat = await onlyChat(s);

    for (const origin of [undefined, 'https://evil.example']) {
      for (const url of [`/api/chats/${chat.id}/messages`, `/api/chats/${chat.id}/read`]) {
        const response = await s.app.inject({
          method: 'POST',
          url,
          headers: { cookie: s.owner.cookie, ...(origin === undefined ? {} : { origin }) },
          payload: { text: 'x', clientKey: newKey() },
        });
        expect(response.statusCode, `${String(origin)} ${url}`).toBe(403);
      }
    }
    expect(s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE)).toEqual([]);
  });

  it('ответ не принимает номер аккаунта и чат Telegram из тела', async () => {
    const s = await setup();
    await deliver(s, { text: 'вопрос' }, 555);
    const chat = await onlyChat(s);
    const stranger = await newOwner(database);

    const response = await cabinetCall(s.app, 'POST', `/api/chats/${chat.id}/messages`, s.owner, {
      text: 'Ответ',
      clientKey: newKey(),
      accountId: stranger.accountId,
      chatId: '999',
    });

    expect(response.statusCode).toBe(201);
    const [row] = await database.db
      .select()
      .from(messages)
      .where(eq(messages.id, chatMessageResponseSchema.parse(response.json()).message.id));
    expect(row?.accountId).toBe(s.owner.accountId);
    expect(row?.conversationId).toBe(chat.id);
  });
});
