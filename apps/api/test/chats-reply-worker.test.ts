import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { chatListResponseSchema, chatMessageResponseSchema } from '@saas/shared';
import { clientBots, messages } from '../src/db/index.ts';
import { runReplyJob, type ReplyWorkerDeps } from '../src/modules/conversations/send-reply.ts';
import { PlatformError } from '../src/modules/platforms/platform.ts';
import { REPLY_MESSAGES_QUEUE } from '../src/queue.ts';
import { cabinetCall } from './helpers/bots-app.ts';
import { chatSetup, deliver, type ChatSetup } from './helpers/chat-fixtures.ts';
import { createProductTestDatabase, type ProductTestDatabase } from './helpers/product-database.ts';

// TASK-025: фоновая отправка ответа менеджера посетителю через площадку (заглушка Telegram).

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

type Reply = { s: ChatSetup; messageId: string; job: unknown; deps: ReplyWorkerDeps };

let keyCounter = 0;

// Чат посетителя 4242 и ответ менеджера в нём (задача в очереди ещё не выполнена).
async function replyInChat(text = 'Ответ <b>менеджера</b>'): Promise<Reply> {
  const s = await chatSetup(opened, database);
  await deliver(s, { text: 'вопрос' }, 4242);
  const list = chatListResponseSchema.parse(
    (await cabinetCall(s.app, 'GET', '/api/chats', s.owner)).json(),
  );
  const chatId = list.chats[0]?.id ?? '';
  keyCounter += 1;
  const response = await cabinetCall(s.app, 'POST', `/api/chats/${chatId}/messages`, s.owner, {
    text,
    clientKey: `worker${String(keyCounter).padStart(10, '0')}`,
  });
  expect(response.statusCode, response.body).toBe(201);
  const messageId = chatMessageResponseSchema.parse(response.json()).message.id;
  const job = s.runtime.queue.sent.find((item) => item.name === REPLY_MESSAGES_QUEUE)?.data;
  return { s, messageId, job, deps: s.deps };
}

async function rowOf(messageId: string) {
  const [row] = await database.db.select().from(messages).where(eq(messages.id, messageId));
  return row;
}

const sends = (s: ChatSetup) =>
  s.runtime.platforms.telegram.calls.filter((call) => call.method === 'sendText');

describe('отправка ответа', () => {
  it('уходит текстом в чат посетителя из базы, статус «отправлено»', async () => {
    const r = await replyInChat();
    const before = sends(r.s).length;

    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);

    expect(sends(r.s).slice(before)).toEqual([
      { method: 'sendText', token: r.s.token, chatId: '4242', text: 'Ответ <b>менеджера</b>' },
    ]);
    expect(await rowOf(r.messageId)).toMatchObject({ status: 'sent', error: null });
  });

  it('повтор задачи после отправки: второго сообщения в Telegram нет', async () => {
    const r = await replyInChat();
    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);
    const after = sends(r.s).length;

    await runReplyJob({ data: r.job, retryCount: 1 }, r.deps);

    expect(sends(r.s)).toHaveLength(after);
  });

  it('429: ожидание retry_after и повтор, затем «отправлено»', async () => {
    const r = await replyInChat();
    r.s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('rate_limited', { retryAfterSeconds: 7 }),
    ];

    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);

    expect(r.s.sleeps).toEqual([7000]);
    expect(await rowOf(r.messageId)).toMatchObject({ status: 'sent' });
  });

  it('429 с ожиданием дольше минуты: «ошибка», код rate_limited', async () => {
    const r = await replyInChat();
    r.s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('rate_limited', { retryAfterSeconds: 600 }),
    ];

    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);

    expect(r.s.sleeps).toEqual([]);
    expect(await rowOf(r.messageId)).toMatchObject({ status: 'failed', error: 'rate_limited' });
  });

  it('401: бот disconnected, у сообщения bot_disconnected, токена в журнале нет', async () => {
    const r = await replyInChat();
    r.s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('unauthorized', { errorCode: 401 }),
    ];

    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);

    expect(await rowOf(r.messageId)).toMatchObject({ status: 'failed', error: 'bot_disconnected' });
    const [bot] = await database.db.select().from(clientBots).where(eq(clientBots.id, r.s.bot.id));
    expect(bot?.status).toBe('disconnected');
    expect(r.s.logs.text()).not.toContain(r.s.token.split(':')[1]);
  });

  it('403 (посетитель заблокировал бота): код blocked', async () => {
    const r = await replyInChat();
    r.s.runtime.platforms.telegram.failures.sendText = [
      new PlatformError('rejected', { errorCode: 403 }),
    ];

    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);

    expect(await rowOf(r.messageId)).toMatchObject({ status: 'failed', error: 'blocked' });
  });

  it.each([
    ['другой отказ Telegram', new PlatformError('rejected', { errorCode: 400 })],
    ['сеть', new PlatformError('unavailable')],
  ])('%s: код failed, без повтора отправки', async (_name, error) => {
    const r = await replyInChat();
    r.s.runtime.platforms.telegram.failures.sendText = [error];
    const before = sends(r.s).length;

    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);

    expect(sends(r.s)).toHaveLength(before + 1);
    expect(await rowOf(r.messageId)).toMatchObject({ status: 'failed', error: 'failed' });
  });

  it('бот отключили до отправки: не отправляется, код bot_disconnected', async () => {
    const r = await replyInChat();
    await database.db
      .update(clientBots)
      .set({ status: 'disconnected' })
      .where(eq(clientBots.id, r.s.bot.id));
    const before = sends(r.s).length;

    await runReplyJob({ data: r.job, retryCount: 0 }, r.deps);

    expect(sends(r.s)).toHaveLength(before);
    expect(await rowOf(r.messageId)).toMatchObject({ status: 'failed', error: 'bot_disconnected' });
  });

  it('задача чужого аккаунта с номером сообщения: ничего не отправляется', async () => {
    const r = await replyInChat();
    const other = await replyInChat();
    const before = sends(r.s).length;
    const forged = {
      accountId: (other.job as { accountId: string }).accountId,
      messageId: r.messageId,
    };

    await runReplyJob({ data: forged, retryCount: 0 }, r.deps);

    expect(sends(r.s)).toHaveLength(before);
    expect(await rowOf(r.messageId)).toMatchObject({ status: 'sending' });
  });

  it('данные задачи не той формы: в журнал, без повтора', async () => {
    const r = await replyInChat();

    await expect(
      runReplyJob({ data: { accountId: 'x', text: 'чужое' }, retryCount: 0 }, r.deps),
    ).resolves.toBeUndefined();
    expect(r.s.logs.text()).toContain('задача очереди не той формы');
  });
});
