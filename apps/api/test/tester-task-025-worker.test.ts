import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import {
  chatListResponseSchema,
  chatMessageResponseSchema,
  chatMessagesResponseSchema,
} from '@saas/shared';
import { clientBots, messages } from '../src/db/index.ts';
import { runReplyJob, type ReplyWorkerDeps } from '../src/modules/conversations/send-reply.ts';
import { createTelegramPlatform } from '../src/modules/platforms/telegram/client.ts';
import { REPLY_MESSAGES_QUEUE } from '../src/queue.ts';
import { cabinetCall } from './helpers/bots-app.ts';
import { chatSetup, deliver, type ChatSetup } from './helpers/chat-fixtures.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-025 (tester): фоновая отправка ответа через настоящий клиент Telegram с заглушкой fetch.
// Так проверяется, что именно уходит в sendMessage (без parse_mode), и разбор ответов
// Telegram (429 с retry_after, 401, 403, сбой сети). В сеть тесты не ходят.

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

type FetchCall = { url: string; body: Record<string, unknown> };
type TelegramAnswer = { status: number; body: unknown } | Error;

// Заглушка fetch: ответы по очереди, после них «ок».
function fakeFetch(answers: TelegramAnswer[]) {
  const calls: FetchCall[] = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const answer = answers.shift() ?? {
      status: 200,
      body: { ok: true, result: { message_id: 1 } },
    };
    if (answer instanceof Error) {
      throw answer;
    }
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
  return { calls, fetch };
}

const tooMany = (seconds: number): TelegramAnswer => ({
  status: 429,
  body: {
    ok: false,
    error_code: 429,
    description: 'Too Many Requests: retry after ' + String(seconds),
    parameters: { retry_after: seconds },
  },
});

const telegramError = (code: number, description: string): TelegramAnswer => ({
  status: code,
  body: { ok: false, error_code: code, description },
});

type Prepared = {
  s: ChatSetup;
  messageId: string;
  chatId: string;
  job: unknown;
  deps: ReplyWorkerDeps;
  calls: FetchCall[];
  sleeps: number[];
};

let keyCounter = 0;

// Чат посетителя 4242, ответ менеджера (задача ещё не выполнена), клиент Telegram с заглушкой.
async function prepare(answers: TelegramAnswer[], text = 'Ответ'): Promise<Prepared> {
  const s = await chatSetup(opened, database);
  await deliver(s, { text: 'вопрос' }, 4242);
  const list = chatListResponseSchema.parse(
    (await cabinetCall(s.app, 'GET', '/api/chats', s.owner)).json(),
  );
  const chatId = list.chats[0]?.id ?? '';
  keyCounter += 1;
  const response = await cabinetCall(s.app, 'POST', `/api/chats/${chatId}/messages`, s.owner, {
    text,
    clientKey: `t025worker${String(keyCounter).padStart(8, '0')}`,
  });
  expect(response.statusCode, response.body).toBe(201);
  const messageId = chatMessageResponseSchema.parse(response.json()).message.id;
  const job = s.runtime.queue.sent.find((item) => item.name === REPLY_MESSAGES_QUEUE)?.data;
  const { calls, fetch } = fakeFetch(answers);
  const sleeps: number[] = [];
  const deps: ReplyWorkerDeps = {
    platforms: { telegram: createTelegramPlatform({ fetch }) },
    cipher: s.runtime.cipher,
    log: s.app.log,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return { s, messageId, chatId, job, deps, calls, sleeps };
}

async function rowOf(messageId: string) {
  const [row] = await database.db.select().from(messages).where(eq(messages.id, messageId));
  return row;
}

async function botStatus(p: Prepared) {
  const [bot] = await database.db.select().from(clientBots).where(eq(clientBots.id, p.s.bot.id));
  return bot?.status;
}

// Секретная часть токена (после двоеточия): её не должно быть ни в журнале, ни в базе.
const secretOf = (p: Prepared) => p.s.token.split(':')[1] ?? 'нет секрета';

async function cabinetMessage(p: Prepared) {
  const page = chatMessagesResponseSchema.parse(
    (await cabinetCall(p.s.app, 'GET', `/api/chats/${p.chatId}/messages`, p.s.owner)).json(),
  );
  return page.messages.find((m) => m.id === p.messageId);
}

describe('что уходит в Telegram', () => {
  it('sendMessage: chat_id из базы, текст как есть, без parse_mode и других полей', async () => {
    const text = '<b>жирный</b> *Markdown* _x_ [a](javascript:alert(1)) &amp;';
    const p = await prepare([], text);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]?.url).toMatch(/\/sendMessage$/);
    expect(p.calls[0]?.body).toEqual({ chat_id: '4242', text });
    expect(p.calls[0]?.body).not.toHaveProperty('parse_mode');
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'sent', error: null });
    expect((await cabinetMessage(p))?.status).toBe('sent');
  });

  it('эмодзи и 4096 единиц текста уходят без искажений', async () => {
    const text = '😀'.repeat(2048);
    const p = await prepare([], text);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.calls[0]?.body['text']).toBe(text);
  });

  it('повтор задачи после успеха: второго запроса в Telegram нет, статус не меняется', async () => {
    const p = await prepare([]);
    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    await runReplyJob({ data: p.job, retryCount: 1 }, p.deps);
    await runReplyJob({ data: p.job, retryCount: 2 }, p.deps);

    expect(p.calls).toHaveLength(1);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'sent', error: null });
  });

  it('повтор задачи после ошибки доставки: второго запроса нет, ошибка остаётся', async () => {
    const p = await prepare([telegramError(403, 'Forbidden: bot was blocked by the user')]);
    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    await runReplyJob({ data: p.job, retryCount: 1 }, p.deps);

    expect(p.calls).toHaveLength(1);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'blocked' });
  });
});

describe('429: ожидание retry_after', () => {
  it('малый retry_after (1 с): ждёт 1000 мс, повтор, «отправлено»', async () => {
    const p = await prepare([tooMany(1)]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.sleeps).toEqual([1000]);
    expect(p.calls).toHaveLength(2);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'sent', error: null });
  });

  it('retry_after 0: повтор без ожидания, «отправлено»', async () => {
    const p = await prepare([tooMany(0)]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.sleeps).toEqual([0]);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'sent' });
  });

  it('ровно 60 с: ждёт, затем «отправлено»', async () => {
    const p = await prepare([tooMany(60)]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.sleeps).toEqual([60_000]);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'sent' });
  });

  it('большой retry_after (61 с): не ждёт, «ошибка» rate_limited, один запрос', async () => {
    const p = await prepare([tooMany(61)]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.sleeps).toEqual([]);
    expect(p.calls).toHaveLength(1);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'rate_limited' });
    expect((await cabinetMessage(p))?.error).toBe('rate_limited');
  });

  it('очень большой retry_after (3600 с): не ждёт, rate_limited', async () => {
    const p = await prepare([tooMany(3600)]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.sleeps).toEqual([]);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'rate_limited' });
  });

  it('429 три раза подряд: две паузы, три запроса, затем rate_limited', async () => {
    const p = await prepare([tooMany(2), tooMany(3), tooMany(4)]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.sleeps).toEqual([2000, 3000]);
    expect(p.calls).toHaveLength(3);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'rate_limited' });
  });

  it('429 без parameters: ждёт 1 с по умолчанию', async () => {
    const p = await prepare([{ status: 429, body: { ok: false, error_code: 429 } }]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.sleeps).toEqual([1000]);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'sent' });
  });
});

describe('ошибки Telegram и сети', () => {
  it('401: бот disconnected, сообщение bot_disconnected, следующий ответ 409', async () => {
    const p = await prepare([telegramError(401, 'Unauthorized')]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'bot_disconnected' });
    expect(await botStatus(p)).toBe('disconnected');
    expect((await cabinetMessage(p))?.error).toBe('bot_disconnected');
    const next = await cabinetCall(p.s.app, 'POST', `/api/chats/${p.chatId}/messages`, p.s.owner, {
      text: 'ещё',
      clientKey: 'after401key000000001',
    });
    expect(next.statusCode).toBe(409);
  });

  it('403 (посетитель заблокировал бота): blocked, бот остаётся подключённым', async () => {
    const p = await prepare([telegramError(403, 'Forbidden: bot was blocked by the user')]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'blocked' });
    expect(await botStatus(p)).toBe('active');
  });

  it.each([
    ['400 chat not found', telegramError(400, 'Bad Request: chat not found')],
    ['500 Telegram', telegramError(500, 'Internal Server Error')],
    ['ответ не JSON', { status: 502, body: '<html>Bad Gateway</html>' }],
    ['ответ JSON не той формы', { status: 200, body: { result: 1 } }],
  ])('%s: failed, без повтора', async (_name, answer) => {
    const p = await prepare([answer as TelegramAnswer]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.calls).toHaveLength(1);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'failed' });
    expect(await botStatus(p)).toBe('active');
  });

  it('сбой сети (ошибка fetch с адресом и токеном): failed, один запрос', async () => {
    const holder: { token: string } = { token: '' };
    const p = await prepare([new Error('fetch failed')]);
    holder.token = p.s.token;
    // Ошибка как у настоящего fetch: в тексте адрес запроса с токеном.
    const { fetch, calls } = fakeFetch([
      new TypeError(`fetch failed: https://api.telegram.org/bot${holder.token}/sendMessage`),
    ]);
    p.deps.platforms.telegram = createTelegramPlatform({ fetch });

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(calls).toHaveLength(1);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'failed' });
    expect(p.s.logs.text()).not.toContain(secretOf(p));
  });

  it('токен не расшифровывается: бот disconnected, сообщение bot_disconnected, запроса нет', async () => {
    const p = await prepare([]);
    await database.db
      .update(clientBots)
      .set({ tokenEncrypted: 'v1.AAAA.BBBB.CCCC' })
      .where(eq(clientBots.id, p.s.bot.id));

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    expect(p.calls).toHaveLength(0);
    expect(await rowOf(p.messageId)).toMatchObject({ status: 'failed', error: 'bot_disconnected' });
    expect(await botStatus(p)).toBe('disconnected');
  });

  it.each([
    ['401', telegramError(401, 'Unauthorized')],
    ['403', telegramError(403, 'Forbidden: bot was blocked by the user')],
    ['429 долгий', tooMany(600)],
    ['500', telegramError(500, 'Internal Server Error')],
  ])('%s: токена нет в журнале, в строке сообщения и в ответе кабинета', async (_name, answer) => {
    const p = await prepare([answer]);

    await runReplyJob({ data: p.job, retryCount: 0 }, p.deps);

    const secret = secretOf(p);
    expect(p.s.logs.text()).not.toContain(secret);
    const row = await rowOf(p.messageId);
    expect(JSON.stringify(row)).not.toContain(secret);
    // В коде ошибки только код из списка, без текста Telegram.
    expect(['blocked', 'bot_disconnected', 'rate_limited', 'failed']).toContain(row?.error);
    expect(JSON.stringify(row)).not.toContain('Forbidden');
    const body = (await cabinetCall(p.s.app, 'GET', `/api/chats/${p.chatId}/messages`, p.s.owner))
      .body;
    expect(body).not.toContain(secret);
    expect(body).not.toContain('Unauthorized');
  });
});
