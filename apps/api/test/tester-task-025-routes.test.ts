import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { and, eq } from 'drizzle-orm';
import {
  chatDetailResponseSchema,
  chatListResponseSchema,
  chatMessageResponseSchema,
  chatMessagesResponseSchema,
  type ChatSummary,
} from '@saas/shared';
import { conversations, messages, visits } from '../src/db/index.ts';
import { REPLY_MESSAGES_QUEUE } from '../src/queue.ts';
import { cabinetCall, newMemberOf, newOwner, type Person } from './helpers/bots-app.ts';
import { chatSetup, deliver, newVisit, type ChatSetup } from './helpers/chat-fixtures.ts';
import { newBotToken } from './helpers/fake-platform.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-025 (tester): маршруты чатов кабинета. Граничные случаи ответа, гонка одинаковых
// запросов, подделанные курсоры, постраничность на границах, изоляция аккаунтов.
// Telegram заменён заглушкой (FakeTelegram), очередь в памяти: в сеть тесты не ходят.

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

let keyCounter = 0;
function newKey(): string {
  keyCounter += 1;
  return `tester025_${String(keyCounter).padStart(10, '0')}`;
}

async function listChats(s: ChatSetup, person: Person = s.owner, query = '') {
  const response = await cabinetCall(s.app, 'GET', `/api/chats${query}`, person);
  expect(response.statusCode, response.body).toBe(200);
  return chatListResponseSchema.parse(response.json());
}

async function onlyChat(s: ChatSetup, person: Person = s.owner): Promise<ChatSummary> {
  const { chats } = await listChats(s, person);
  expect(chats).toHaveLength(1);
  const [chat] = chats;
  if (chat === undefined) {
    throw new Error('чата нет');
  }
  return chat;
}

async function history(s: ChatSetup, chatId: string, query = '', person: Person = s.owner) {
  const response = await cabinetCall(s.app, 'GET', `/api/chats/${chatId}/messages${query}`, person);
  expect(response.statusCode, response.body).toBe(200);
  return chatMessagesResponseSchema.parse(response.json());
}

async function detailOf(s: ChatSetup, chatId: string, person: Person = s.owner) {
  const response = await cabinetCall(s.app, 'GET', `/api/chats/${chatId}`, person);
  expect(response.statusCode, response.body).toBe(200);
  return chatDetailResponseSchema.parse(response.json());
}

function reply(s: ChatSetup, chatId: string, payload: unknown, person: Person = s.owner) {
  return cabinetCall(s.app, 'POST', `/api/chats/${chatId}/messages`, person, payload);
}

const replyJobs = (s: ChatSetup) =>
  s.runtime.queue.sent.filter((job) => job.name === REPLY_MESSAGES_QUEUE);

async function outgoingRows(chatId: string) {
  return database.db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, chatId), eq(messages.direction, 'out')));
}

// Чат с одним входящим сообщением.
async function chatWithQuestion(limits = {}) {
  const s = await setup(limits);
  await deliver(s, { text: 'вопрос' }, 777);
  const chat = await onlyChat(s);
  return { s, chat };
}

// Чаты напрямую в базе: count штук с одним временем последнего сообщения.
async function insertChats(s: ChatSetup, count: number, at = new Date('2026-12-01T10:00:00Z')) {
  if (count === 0) {
    return;
  }
  await database.db.insert(conversations).values(
    Array.from({ length: count }, (_, index) => ({
      accountId: s.owner.accountId,
      clientBotId: s.bot.id,
      platform: 'telegram' as const,
      messengerUserId: String(900_000 + index),
      lastMessageAt: at,
    })),
  );
}

async function insertMessages(
  s: ChatSetup,
  chatId: string,
  count: number,
  at = new Date('2026-12-01T10:00:00Z'),
) {
  await database.db.insert(messages).values(
    Array.from({ length: count }, (_, index) => ({
      accountId: s.owner.accountId,
      conversationId: chatId,
      direction: 'in' as const,
      type: 'text' as const,
      text: `m${index}`,
      createdAt: at,
    })),
  );
}

// Чат без сообщений (входящих нет) для проверки страниц истории ровно на границе.
async function emptyChat(s: ChatSetup): Promise<string> {
  const [row] = await database.db
    .insert(conversations)
    .values({
      accountId: s.owner.accountId,
      clientBotId: s.bot.id,
      platform: 'telegram',
      messengerUserId: '123123',
    })
    .returning({ id: conversations.id });
  return row?.id ?? '';
}

describe('ответ: гонка и ключ повтора', () => {
  it('два одновременных POST с одним clientKey: одна строка, одна задача, одно сообщение', async () => {
    const { s, chat } = await chatWithQuestion();
    const key = newKey();

    const [a, b] = await Promise.all([
      reply(s, chat.id, { text: 'Ответ', clientKey: key }),
      reply(s, chat.id, { text: 'Ответ', clientKey: key }),
    ]);

    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    const idA = chatMessageResponseSchema.parse(a.json()).message.id;
    const idB = chatMessageResponseSchema.parse(b.json()).message.id;
    expect(idA).toBe(idB);
    expect(await outgoingRows(chat.id)).toHaveLength(1);
    expect(replyJobs(s)).toHaveLength(1);
  });

  it('пять одновременных POST с одним ключом: одна строка, одна задача', async () => {
    const { s, chat } = await chatWithQuestion();
    const key = newKey();

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => reply(s, chat.id, { text: 'Ответ', clientKey: key })),
    );

    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(4);
    expect(await outgoingRows(chat.id)).toHaveLength(1);
    expect(replyJobs(s)).toHaveLength(1);
  });

  it('тот же ключ с другим текстом: возвращается первое сообщение, текст не меняется', async () => {
    const { s, chat } = await chatWithQuestion();
    const key = newKey();

    await reply(s, chat.id, { text: 'Первый', clientKey: key });
    const second = await reply(s, chat.id, { text: 'Второй', clientKey: key });

    expect(second.statusCode).toBe(200);
    expect(chatMessageResponseSchema.parse(second.json()).message.text).toBe('Первый');
    expect(await outgoingRows(chat.id)).toHaveLength(1);
  });

  it('тот же clientKey в другом чате: два разных сообщения, две задачи', async () => {
    const s = await setup();
    await deliver(s, { text: 'раз' }, 1001);
    await deliver(s, { text: 'два' }, 1002);
    const { chats } = await listChats(s);
    expect(chats).toHaveLength(2);
    const key = newKey();

    const first = await reply(s, chats[0]?.id ?? '', { text: 'Ответ', clientKey: key });
    const second = await reply(s, chats[1]?.id ?? '', { text: 'Ответ', clientKey: key });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(chatMessageResponseSchema.parse(first.json()).message.id).not.toBe(
      chatMessageResponseSchema.parse(second.json()).message.id,
    );
    expect(replyJobs(s)).toHaveLength(2);
  });

  it.each([
    ['нет ключа', { text: 'Ответ' }],
    ['короткий', { text: 'Ответ', clientKey: 'abc' }],
    ['со слешем', { text: 'Ответ', clientKey: 'abcdefgh/ijklmnop' }],
    ['с пробелом', { text: 'Ответ', clientKey: 'abcdefgh ijklmnop' }],
    ['кириллица', { text: 'Ответ', clientKey: 'ключключключключ' }],
    ['65 символов', { text: 'Ответ', clientKey: 'a'.repeat(65) }],
    ['число', { text: 'Ответ', clientKey: 1234567890123456 }],
    ['null', { text: 'Ответ', clientKey: null }],
  ])('неверный clientKey (%s): 400, сообщения и задачи нет', async (_name, payload) => {
    const { s, chat } = await chatWithQuestion();

    const response = await reply(s, chat.id, payload);

    expect(response.statusCode).toBe(400);
    expect(await outgoingRows(chat.id)).toHaveLength(0);
    expect(replyJobs(s)).toEqual([]);
  });
});

describe('ответ: текст', () => {
  it.each([
    ['пустая строка', ''],
    ['пробелы', '     '],
    ['переводы строк и табуляция', '\n\t \r\n'],
    ['4097 символов', 'я'.repeat(4097)],
    ['не строка', 42],
    ['null', null],
    ['массив', ['a']],
  ])('текст «%s»: 400, сообщения нет', async (_name, text) => {
    const { s, chat } = await chatWithQuestion();

    const response = await reply(s, chat.id, { text, clientKey: newKey() });

    expect(response.statusCode).toBe(400);
    expect(await outgoingRows(chat.id)).toHaveLength(0);
    expect(replyJobs(s)).toEqual([]);
  });

  it('тело не JSON: 400 (или 415), не 500', async () => {
    const { s, chat } = await chatWithQuestion();

    const response = await s.app.inject({
      method: 'POST',
      url: `/api/chats/${chat.id}/messages`,
      headers: {
        cookie: s.owner.cookie,
        origin: 'https://cabinet.example.test',
        'content-type': 'application/json',
      },
      payload: '{"text": "Ответ",',
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.statusCode).toBeLessThan(500);
    expect(await outgoingRows(chat.id)).toHaveLength(0);
  });

  it('ровно 4096 символов с пробелами по краям: края обрезаются, принимается целиком', async () => {
    const { s, chat } = await chatWithQuestion();
    const text = 'я'.repeat(4096);

    const response = await reply(s, chat.id, { text: `  ${text}\n`, clientKey: newKey() });

    expect(response.statusCode).toBe(201);
    expect(chatMessageResponseSchema.parse(response.json()).message.text).toBe(text);
  });

  // Зафиксировано поведение: сервер (Zod 4, .max) считает длину в кодовых точках Unicode,
  // а не в единицах UTF-16 и не в графемах. Эмодзи вне BMP — одна точка (две единицы UTF-16),
  // составной эмодзи семьи — пять точек. 4096 эмодзи (8192 единицы UTF-16) принимаются;
  // как считает Telegram — проверить вживую в TASK-026 (поле кабинета maxlength считает UTF-16).
  it('эмодзи: 4096 штук (4096 кодовых точек) принимается, текст сохраняется без искажений', async () => {
    const { s, chat } = await chatWithQuestion();
    const text = '😀'.repeat(4096);
    expect(text.length).toBe(8192);

    const response = await reply(s, chat.id, { text, clientKey: newKey() });

    expect(response.statusCode).toBe(201);
    const { message } = chatMessageResponseSchema.parse(response.json());
    expect(message.text).toBe(text);
    const [row] = await outgoingRows(chat.id);
    expect(row?.text).toBe(text);
  });

  it('эмодзи: 4097 штук (4097 кодовых точек) отклоняется: 400', async () => {
    const { s, chat } = await chatWithQuestion();

    const response = await reply(s, chat.id, { text: '😀'.repeat(4097), clientKey: newKey() });

    expect(response.statusCode).toBe(400);
    expect(await outgoingRows(chat.id)).toHaveLength(0);
  });

  it('составной эмодзи считается по кодовым точкам: 820 семей (4100 точек) — 400', async () => {
    const { s, chat } = await chatWithQuestion();
    const family = '👨‍👩‍👧';
    expect([...family]).toHaveLength(5);

    const ok = await reply(s, chat.id, { text: family.repeat(819), clientKey: newKey() });
    const tooLong = await reply(s, chat.id, { text: family.repeat(820), clientKey: newKey() });

    expect(ok.statusCode).toBe(201);
    expect(tooLong.statusCode).toBe(400);
  });

  it('эмодзи-последовательности, нулевой символ ширины и RTL сохраняются как есть', async () => {
    const { s, chat } = await chatWithQuestion();
    const text = '👨‍👩‍👧 test​‮abc';

    const response = await reply(s, chat.id, { text, clientKey: newKey() });

    expect(response.statusCode).toBe(201);
    expect(chatMessageResponseSchema.parse(response.json()).message.text).toBe(text);
  });

  it('HTML и Markdown сохраняются как текст, без изменений', async () => {
    const { s, chat } = await chatWithQuestion();
    const text =
      '<b>жирный</b> *звёздочки* _курсив_ [ссылка](javascript:alert(1)) <script>x</script>';

    const response = await reply(s, chat.id, { text, clientKey: newKey() });

    expect(response.statusCode).toBe(201);
    expect(chatMessageResponseSchema.parse(response.json()).message.text).toBe(text);
  });

  it('тело больше предела маршрута: 413, сообщения нет', async () => {
    const { s, chat } = await chatWithQuestion();

    const response = await reply(s, chat.id, { text: 'я'.repeat(40_000), clientKey: newKey() });

    expect(response.statusCode).toBe(413);
    expect(await outgoingRows(chat.id)).toHaveLength(0);
  });
});

describe('ответ: предел частоты и состояние бота', () => {
  it('предел по умолчанию 60 в минуту на аккаунт: 61-й ответ 429, другой аккаунт не затронут', async () => {
    const { s, chat } = await chatWithQuestion();

    for (let index = 0; index < 60; index += 1) {
      const response = await reply(s, chat.id, { text: `ответ ${index}`, clientKey: newKey() });
      expect(response.statusCode, `ответ ${index}`).toBe(201);
    }
    const over = await reply(s, chat.id, { text: 'лишний', clientKey: newKey() });

    expect(over.statusCode).toBe(429);
    expect(over.json()).toEqual({ error: 'too_many_requests' });
    expect(await outgoingRows(chat.id)).toHaveLength(60);
    expect(replyJobs(s)).toHaveLength(60);
    // Чтение пределом ответов не ограничено.
    expect((await listChats(s)).chats).toHaveLength(1);
  }, 60_000);

  it('предел на аккаунт, а не на сервер: другой аккаунт отвечает, когда первый упёрся', async () => {
    const s = await setup({ repliesPerAccount: { limit: 1, windowMs: 60_000 } });
    await deliver(s, { text: 'вопрос' }, 1);
    const chat = await onlyChat(s);
    expect((await reply(s, chat.id, { text: 'раз', clientKey: newKey() })).statusCode).toBe(201);
    expect((await reply(s, chat.id, { text: 'два', clientKey: newKey() })).statusCode).toBe(429);

    // Второй аккаунт с ботом на том же приложении (тот же ограничитель).
    const other = await newOwner(database);
    const token = newBotToken(s.runtime.platforms.telegram);
    const connected = await cabinetCall(s.app, 'POST', '/api/bots', other, { token });
    expect(connected.statusCode, connected.body).toBe(201);
    const botId = (connected.json() as { bot: { id: string } }).bot.id;
    const secret = s.runtime.platforms.telegram.webhookOf(token)?.secret ?? '';
    await deliver({ ...s, bot: { ...s.bot, id: botId }, secret }, { text: 'вопрос' }, 2);
    const otherChat = await onlyChat(s, other);

    const response = await reply(s, otherChat.id, { text: 'ответ', clientKey: newKey() }, other);

    expect(response.statusCode).toBe(201);
  });

  it('отключённый бот: 409, предел не обходится повтором; чтение работает', async () => {
    const { s, chat } = await chatWithQuestion();
    const disconnected = await cabinetCall(
      s.app,
      'POST',
      `/api/bots/${s.bot.id}/disconnect`,
      s.owner,
    );
    expect(disconnected.statusCode, disconnected.body).toBe(200);

    const response = await reply(s, chat.id, { text: 'Ответ', clientKey: newKey() });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'bot_disconnected' });
    expect(await outgoingRows(chat.id)).toHaveLength(0);
    expect((await detailOf(s, chat.id)).botActive).toBe(false);
    expect((await history(s, chat.id)).messages.length).toBeGreaterThan(0);
  });

  it('бот удалён: чат исчезает вместе с ботом, ответ 404', async () => {
    const { s, chat } = await chatWithQuestion();
    const removed = await cabinetCall(s.app, 'DELETE', `/api/bots/${s.bot.id}`, s.owner);
    expect(removed.statusCode, removed.body).toBe(204);

    const response = await reply(s, chat.id, { text: 'Ответ', clientKey: newKey() });

    expect(response.statusCode).toBe(404);
    expect((await listChats(s)).chats).toEqual([]);
  });
});

describe('курсор: подделка', () => {
  // Курсор из чужого аккаунта (настоящий, правильного вида): только позиция, свои данные.
  it('курсор другого аккаунта: 200, только свои чаты, чужих нет', async () => {
    const mine = await setup();
    await insertChats(mine, 5);
    const theirs = await setup();
    await insertChats(theirs, 35);
    const theirPage = await listChats(theirs);
    const theirIds = new Set(theirPage.chats.map((chat) => chat.id));
    expect(theirPage.nextCursor).not.toBeNull();

    const page = await listChats(mine, mine.owner, `?cursor=${theirPage.nextCursor ?? ''}`);

    expect(page.chats.some((chat) => theirIds.has(chat.id))).toBe(false);
    const ownIds = new Set((await listChats(mine)).chats.map((chat) => chat.id));
    expect(page.chats.every((chat) => ownIds.has(chat.id))).toBe(true);
  });

  it('курсор с номером чужого чата в истории своего чата: только свои сообщения', async () => {
    const mine = await setup();
    await deliver(mine, { text: 'моё' });
    const myChat = await onlyChat(mine);
    const theirs = await setup();
    await deliver(theirs, { text: 'чужое секретное' });
    const theirChat = await onlyChat(theirs);

    // 4102444800000000 мкс: 2100 год, позже любого сообщения.
    const page = await history(mine, myChat.id, `?cursor=4102444800000000_${theirChat.id}`);

    expect(JSON.stringify(page)).not.toContain('чужое секретное');
    expect(page.messages.map((m) => m.text)).toEqual(['моё']);
  });

  // Курсор из будущего (вплоть до 18 девяток): 200, все свои строки, чужих нет.
  it.each([
    ['время 10^17 мкс', `100000000000000000_ffffffff-ffff-ffff-ffff-ffffffffffff`],
    ['18 девяток', `999999999999999999_ffffffff-ffff-ffff-ffff-ffffffffffff`],
    ['2100 год', `4102444800000000_ffffffff-ffff-ffff-ffff-ffffffffffff`],
  ])('курсор из будущего «%s» в списке: 200, все свои чаты, чужих нет', async (_name, cursor) => {
    const mine = await setup();
    await insertChats(mine, 3);
    const stranger = await setup();
    await insertChats(stranger, 3);
    const strangerIds = new Set((await listChats(stranger)).chats.map((chat) => chat.id));
    const ownIds = (await listChats(mine)).chats.map((chat) => chat.id);

    const page = await listChats(mine, mine.owner, `?cursor=${cursor}`);

    expect(page.chats.some((chat) => strangerIds.has(chat.id))).toBe(false);
    expect(page.chats.map((chat) => chat.id)).toEqual(ownIds);
    expect(page.nextCursor).toBeNull();
  });

  it.each([
    ['время 10^17 мкс', `100000000000000000_ffffffff-ffff-ffff-ffff-ffffffffffff`],
    ['18 девяток', `999999999999999999_ffffffff-ffff-ffff-ffff-ffffffffffff`],
  ])('курсор из будущего «%s» в истории: 200, свои сообщения', async (_name, cursor) => {
    const { s, chat } = await chatWithQuestion();

    const page = await history(s, chat.id, `?cursor=${cursor}`);

    expect(page.messages.map((m) => m.text)).toEqual(['вопрос']);
  });

  it('курсор «ноль»: пусто, страниц дальше нет', async () => {
    const { s, chat } = await chatWithQuestion();

    const zero = '0_00000000-0000-0000-0000-000000000000';
    expect(await listChats(s, s.owner, `?cursor=${zero}`)).toEqual({ chats: [], nextCursor: null });
    expect(await history(s, chat.id, `?cursor=${zero}`)).toEqual({
      messages: [],
      nextCursor: null,
    });
  });

  it.each([
    ['base64 мусор', 'MTIzX2FiYw=='],
    ['base64url', 'eyJpZCI6MX0'],
    ['SQL', `1_x' OR '1'='1`],
    ['два курсора', `1_${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}&cursor=2`],
    ['заглавные в номере', '1_AAAAAAAA-0000-0000-0000-000000000000'],
    ['19 цифр', `${'1'.repeat(19)}_00000000-0000-0000-0000-000000000000`],
    ['пустой', ''],
  ])('курсор «%s»: 400 в списке и истории', async (_name, cursor) => {
    const { s, chat } = await chatWithQuestion();
    const query = `?cursor=${encodeURIComponent(cursor)}`;

    const list = await cabinetCall(s.app, 'GET', `/api/chats${query}`, s.owner);
    const own = await cabinetCall(s.app, 'GET', `/api/chats/${chat.id}/messages${query}`, s.owner);

    expect(list.statusCode, list.body).toBe(400);
    expect(own.statusCode, own.body).toBe(400);
  });
});

describe('постраничность на границах', () => {
  it.each([
    [30, [30], false],
    [31, [30, 1], true],
    [60, [30, 30], true],
  ])('список: %i чатов -> страницы %j', async (count, pages, hasSecond) => {
    const s = await setup();
    await insertChats(s, count);

    const sizes: number[] = [];
    const ids: string[] = [];
    let cursor: string | null = null;
    let first = true;
    while (first || cursor !== null) {
      first = false;
      const page = await listChats(s, s.owner, cursor === null ? '' : `?cursor=${cursor}`);
      sizes.push(page.chats.length);
      ids.push(...page.chats.map((chat) => chat.id));
      cursor = page.nextCursor;
    }

    expect(sizes).toEqual(pages);
    expect(sizes.length > 1).toBe(hasSecond);
    expect(new Set(ids).size).toBe(count);
  });

  it.each([
    [50, [50]],
    [51, [50, 1]],
    [100, [50, 50]],
  ])('история: %i сообщений -> страницы %j', async (count, pages) => {
    const s = await setup();
    const chatId = await emptyChat(s);
    await insertMessages(s, chatId, count);

    const sizes: number[] = [];
    const ids: string[] = [];
    let cursor: string | null = null;
    let first = true;
    while (first || cursor !== null) {
      first = false;
      const page = await history(s, chatId, cursor === null ? '' : `?cursor=${cursor}`);
      sizes.push(page.messages.length);
      ids.push(...page.messages.map((m) => m.id));
      cursor = page.nextCursor;
    }

    expect(sizes).toEqual(pages);
    expect(new Set(ids).size).toBe(count);
  });

  it('одинаковое время: порядок по номеру строки (убывание), стабилен между запросами', async () => {
    const s = await setup();
    const chatId = await emptyChat(s);
    await insertMessages(s, chatId, 10);

    const a = (await history(s, chatId)).messages.map((m) => m.id);
    const b = (await history(s, chatId)).messages.map((m) => m.id);

    expect(a).toEqual(b);
    expect(a).toEqual([...a].sort().reverse());
  });

  it('список при одинаковом времени: порядок по номеру чата (убывание)', async () => {
    const s = await setup();
    await insertChats(s, 7);

    const ids = (await listChats(s)).chats.map((chat) => chat.id);

    expect(ids).toEqual([...ids].sort().reverse());
  });

  it('микросекунды: строки одной миллисекунды не теряются между страницами', async () => {
    const s = await setup();
    const chatId = await emptyChat(s);
    // 60 строк с разными микросекундами внутри одной миллисекунды.
    for (let index = 0; index < 60; index += 1) {
      await database.client.query(
        `insert into messages (account_id, conversation_id, direction, type, text, created_at)
         values ($1, $2, 'in', 'text', $3, timestamptz '2026-12-01 10:00:00.123000+00' + ($4::int * interval '1 microsecond'))`,
        [s.owner.accountId, chatId, `u${index}`, index % 999],
      );
    }

    const first = await history(s, chatId);
    const second = await history(s, chatId, `?cursor=${first.nextCursor ?? ''}`);

    const all = [...first.messages, ...second.messages].map((m) => m.id);
    expect(new Set(all).size).toBe(60);
    expect(second.nextCursor).toBeNull();
  });
});

describe('визиты и источник', () => {
  it('чат с несколькими визитами: в списке последний, в чате все, новые первыми', async () => {
    const s = await setup();
    const a = await newVisit(database, s, 'MultiVisitA00001', { utmSource: 'first' });
    const b = await newVisit(database, s, 'MultiVisitB00002', { utmSource: 'second' });
    const c = await newVisit(database, s, 'MultiVisitC00003', { utmSource: 'third' });
    await deliver(s, { text: '/start v_MultiVisitA00001' });
    await deliver(s, { text: '/start v_MultiVisitB00002' });
    await deliver(s, { text: '/start v_MultiVisitC00003' });
    // Повторный /start по первой ссылке: второй строки визита нет.
    await deliver(s, { text: '/start v_MultiVisitA00001' });
    const chat = await onlyChat(s);

    expect(chat.lastVisit?.utmSource).toBe('third');
    const detail = await detailOf(s, chat.id);
    expect(detail.visits.map((visit) => visit.id)).toEqual([c, b, a]);
  });

  it('визит удалён: строка /start остаётся без ссылки, у чата визитов нет, «без источника»', async () => {
    const s = await setup();
    const visitId = await newVisit(database, s, 'DeletedVisit0001', { utmSource: 'yandex' });
    await deliver(s, { text: '/start v_DeletedVisit0001' });
    const chat = await onlyChat(s);
    expect(chat.lastVisit?.id).toBe(visitId);

    await database.db.delete(visits).where(eq(visits.id, visitId));

    const after = await onlyChat(s);
    expect(after.lastVisit).toBeNull();
    expect((await detailOf(s, chat.id)).visits).toEqual([]);
    const start = (await history(s, chat.id)).messages.find((m) => m.type === 'start');
    expect(start).toBeDefined();
    expect(start?.visitId).toBeNull();
  });

  it('сайт удалён через кабинет: чат и история остаются, визитов нет', async () => {
    const s = await setup();
    await newVisit(database, s, 'SiteGoneVisit001');
    await deliver(s, { text: '/start v_SiteGoneVisit001' });
    await deliver(s, { text: 'привет' });
    const chat = await onlyChat(s);

    const removed = await cabinetCall(s.app, 'DELETE', `/api/sites/${s.siteId}`, s.owner);
    expect(removed.statusCode, removed.body).toBe(204);

    const after = await onlyChat(s);
    expect(after.lastVisit).toBeNull();
    expect(after.lastMessage?.text).toBe('привет');
    const detail = await detailOf(s, chat.id);
    expect(detail.visits).toEqual([]);
    const lines = (await history(s, chat.id)).messages;
    expect(lines.find((m) => m.type === 'start')?.visitId).toBeNull();
    expect(lines.some((m) => m.text === 'привет')).toBe(true);
  });

  it('чат без визита: lastVisit null, визитов нет, строки /start нет', async () => {
    const s = await setup();
    await deliver(s, { text: 'нашёл сам' });
    const chat = await onlyChat(s);

    expect(chat.lastVisit).toBeNull();
    expect((await detailOf(s, chat.id)).visits).toEqual([]);
    expect((await history(s, chat.id)).messages.some((m) => m.type === 'start')).toBe(false);
  });

  it('визит чужого сайта (сайт не привязан к боту): не привязывается', async () => {
    const s = await setup();
    const other = await cabinetCall(s.app, 'POST', '/api/sites', s.owner, {
      domain: 'unbound025.ru',
    });
    expect(other.statusCode, other.body).toBe(201);
    const siteId = (other.json() as { site: { id: string } }).site.id;
    const [row] = await database.db
      .insert(visits)
      .values({
        accountId: s.owner.accountId,
        siteId,
        platform: 'telegram',
        code: 'UnboundVisit0001',
        pageUrl: 'https://unbound025.ru/',
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning({ id: visits.id });
    expect(row).toBeDefined();

    await deliver(s, { text: '/start v_UnboundVisit0001' });
    const chat = await onlyChat(s);

    expect(chat.lastVisit).toBeNull();
    expect(
      (await history(s, chat.id)).messages.find((m) => m.type === 'start')?.visitId,
    ).toBeNull();
  });
});

describe('непрочитанные и отметка read', () => {
  it('исходящие (ответ менеджера, приветствие) не делают чат непрочитанным', async () => {
    const { s, chat } = await chatWithQuestion();
    expect(chat.hasUnread).toBe(true);
    const read = await cabinetCall(s.app, 'POST', `/api/chats/${chat.id}/read`, s.owner);
    expect(read.statusCode).toBe(204);

    const sent = await reply(s, chat.id, { text: 'Ответ', clientKey: newKey() });
    expect(sent.statusCode).toBe(201);

    expect((await onlyChat(s)).hasUnread).toBe(false);
  });

  it('read повторно: 204, без ошибки', async () => {
    const { s, chat } = await chatWithQuestion();

    for (let index = 0; index < 3; index += 1) {
      const response = await cabinetCall(s.app, 'POST', `/api/chats/${chat.id}/read`, s.owner);
      expect(response.statusCode).toBe(204);
    }
    expect((await onlyChat(s)).hasUnread).toBe(false);
  });

  it('отметка одна на чат: member прочитал — у владельца тоже прочитано (известный предел)', async () => {
    const { s, chat } = await chatWithQuestion();
    const member = await newMemberOf(database, s.owner);

    const read = await cabinetCall(s.app, 'POST', `/api/chats/${chat.id}/read`, member);

    expect(read.statusCode).toBe(204);
    expect((await onlyChat(s)).hasUnread).toBe(false);
  });

  it('чат без сообщений: не «непрочитан», lastMessage null', async () => {
    const s = await setup();
    await emptyChat(s);

    const chat = await onlyChat(s);

    expect(chat.hasUnread).toBe(false);
    expect(chat.lastMessage).toBeNull();
  });
});

describe('доступ и изоляция', () => {
  const routes = (chatId: string) =>
    [
      ['GET', `/api/chats/${chatId}`],
      ['GET', `/api/chats/${chatId}/messages`],
      ['POST', `/api/chats/${chatId}/messages`],
      ['POST', `/api/chats/${chatId}/read`],
    ] as const;

  it('сотрудник (member): список, чат, история, read и ответ доступны', async () => {
    const { s, chat } = await chatWithQuestion();
    const member = await newMemberOf(database, s.owner);

    expect((await listChats(s, member)).chats.map((c) => c.id)).toEqual([chat.id]);
    expect((await detailOf(s, chat.id, member)).chat.id).toBe(chat.id);
    expect((await history(s, chat.id, '', member)).messages.length).toBeGreaterThan(0);
    expect(
      (await cabinetCall(s.app, 'POST', `/api/chats/${chat.id}/read`, member)).statusCode,
    ).toBe(204);
    const sent = await reply(s, chat.id, { text: 'от сотрудника', clientKey: newKey() }, member);
    expect(sent.statusCode).toBe(201);
  });

  it('сотрудник другого аккаунта: 404 на всех маршрутах чата, данных не меняет', async () => {
    const { s, chat } = await chatWithQuestion();
    const strangerOwner = await newOwner(database);
    const strangerMember = await newMemberOf(database, strangerOwner);

    expect((await listChats(s, strangerMember)).chats).toEqual([]);
    for (const [method, url] of routes(chat.id)) {
      const response = await cabinetCall(
        s.app,
        method,
        url,
        strangerMember,
        method === 'POST' && url.endsWith('/messages')
          ? { text: 'x', clientKey: newKey() }
          : undefined,
      );
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      expect(response.body).not.toContain('вопрос');
    }
    expect(replyJobs(s)).toEqual([]);
    expect((await onlyChat(s)).hasUnread).toBe(true);
  });

  it('чужой чат с курсором истории: 404, не пустая страница', async () => {
    const { s, chat } = await chatWithQuestion();
    const stranger = await newOwner(database);

    const response = await cabinetCall(
      s.app,
      'GET',
      `/api/chats/${chat.id}/messages?cursor=999999999999999_${chat.id}`,
      stranger,
    );

    expect(response.statusCode).toBe(404);
  });

  it('несуществующий чат (верный UUID): 404 на всех маршрутах', async () => {
    const { s } = await chatWithQuestion();
    const missing = '12345678-1234-4234-8234-123456789012';

    for (const [method, url] of routes(missing)) {
      const response = await cabinetCall(
        s.app,
        method,
        url,
        s.owner,
        method === 'POST' && url.endsWith('/messages')
          ? { text: 'x', clientKey: newKey() }
          : undefined,
      );
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('номер чата заглавными буквами: тот же чат', async () => {
    const { s, chat } = await chatWithQuestion();

    const detail = await detailOf(s, chat.id.toUpperCase());

    expect(detail.chat.id).toBe(chat.id);
  });

  it('номер чата не UUID: 404 на всех маршрутах', async () => {
    const { s } = await chatWithQuestion();

    for (const bad of ['not-a-uuid', '1', "1' or '1'='1", '..%2f..%2fbots']) {
      for (const [method, url] of routes(bad)) {
        const response = await cabinetCall(
          s.app,
          method,
          url,
          s.owner,
          method === 'POST' && url.endsWith('/messages')
            ? { text: 'x', clientKey: newKey() }
            : undefined,
        );
        expect(response.statusCode, `${method} ${url}`).toBe(404);
      }
    }
  });

  it('поддельная или удалённая сессия: 401 на всех маршрутах', async () => {
    const { s, chat } = await chatWithQuestion();
    const forged: Person = {
      cookie: `__Host-session=${'A'.repeat(43)}`,
      userId: s.owner.userId,
      accountId: s.owner.accountId,
    };
    const all = [['GET', '/api/chats'] as const, ...routes(chat.id)];

    for (const [method, url] of all) {
      const response = await cabinetCall(
        s.app,
        method,
        url,
        forged,
        method === 'POST' && url.endsWith('/messages')
          ? { text: 'x', clientKey: newKey() }
          : undefined,
      );
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
    expect(replyJobs(s)).toEqual([]);
  });

  it('Origin похожий на кабинет (другой порт, http, поддомен): 403 у изменяющих', async () => {
    const { s, chat } = await chatWithQuestion();

    for (const origin of [
      'http://cabinet.example.test',
      'https://cabinet.example.test:8443',
      'https://evil.cabinet.example.test',
      'https://cabinet.example.test.evil.ru',
      'null',
    ]) {
      for (const url of [`/api/chats/${chat.id}/messages`, `/api/chats/${chat.id}/read`]) {
        const response = await s.app.inject({
          method: 'POST',
          url,
          headers: { cookie: s.owner.cookie, origin },
          payload: { text: 'x', clientKey: newKey() },
        });
        expect(response.statusCode, `${origin} ${url}`).toBe(403);
      }
    }
    expect(replyJobs(s)).toEqual([]);
    expect((await onlyChat(s)).hasUnread).toBe(true);
  });

  it('ответы чатов не кешируются (Cache-Control: no-store)', async () => {
    const { s, chat } = await chatWithQuestion();

    for (const url of ['/api/chats', `/api/chats/${chat.id}`, `/api/chats/${chat.id}/messages`]) {
      const response = await cabinetCall(s.app, 'GET', url, s.owner);
      expect(response.headers['cache-control'], url).toContain('no-store');
    }
  });

  it('в ответах нет file_id и номера чата Telegram', async () => {
    const s = await setup();
    await deliver(
      s,
      { document: { file_id: 'SECRETFILEID123', file_unique_id: 'u', file_name: 'a.pdf' } },
      987654321,
    );
    const chat = await onlyChat(s);

    const bodies = [
      (await cabinetCall(s.app, 'GET', '/api/chats', s.owner)).body,
      (await cabinetCall(s.app, 'GET', `/api/chats/${chat.id}`, s.owner)).body,
      (await cabinetCall(s.app, 'GET', `/api/chats/${chat.id}/messages`, s.owner)).body,
    ];

    for (const body of bodies) {
      expect(body).not.toContain('SECRETFILEID123');
      expect(body).not.toContain('987654321');
    }
  });
});
