import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { withAccount } from '../../db/index.ts';
import {
  REPLY_MESSAGES_QUEUE,
  REPLY_MESSAGES_RETRY_LIMIT,
  type JobWorkers,
  type QueuedJob,
} from '../../queue.ts';
import { TokenDecryptError, type TokenCipher } from '../../token-cipher.ts';
import { readBotSecrets, setBotStatus, tokenContext } from '../bots/client-bots.ts';
import { PlatformError, type BotPlatforms } from '../platforms/platform.ts';
import { sendTextWithRetry, type Sleep } from '../platforms/send.ts';
import { finishReply, readReplyToSend, type ReplyError } from './replies.ts';

// Фоновая отправка ответа менеджера посетителю (решение В-11, TASK-025).
// Почему через очередь, а не прямо в запросе кабинета: при 429 Telegram просит подождать
// (вживую 35 с), запрос кабинета столько ждать не должен; задача переживает перезапуск сервера.
// Порядок: прочитать сообщение и бота в транзакции, отправить вне транзакции (запрос
// к Telegram не держит соединение с базой), записать итог отдельной транзакцией.
// chat_id берётся только из чата этого аккаунта в базе (conversations.messenger_user_id).

export type ReplyWorkerDeps = {
  platforms: BotPlatforms;
  cipher: TokenCipher;
  log: Pick<FastifyBaseLogger, 'error' | 'warn'>;
  // Пауза перед повтором после 429. В тестах подменяется, чтобы не ждать.
  sleep?: Sleep;
};

// Данные задачи: только номера (Т-12). Проверяются схемой: очередь видна любому запросу saas_app.
const jobDataSchema = z.object({ accountId: z.uuid(), messageId: z.uuid() });

// Ошибка задачи для pg-boss: постоянный текст без причины (Т-13).
export class ReplyJobError extends Error {
  override name = 'ReplyJobError';
  constructor() {
    super('ответ не отправлен');
  }
}

export async function startReplyWorker(workers: JobWorkers, deps: ReplyWorkerDeps): Promise<void> {
  await workers.work(REPLY_MESSAGES_QUEUE, (job) => runReplyJob(job, deps));
}

// Одна попытка задачи. Отказ мессенджера записывается у сообщения и задачу не роняет.
// Сбой нашей стороны (база): повтор очереди, на последней попытке сообщение «ошибка».
export async function runReplyJob(job: QueuedJob, deps: ReplyWorkerDeps): Promise<void> {
  const data = jobDataSchema.safeParse(job.data);
  if (!data.success) {
    deps.log.error({ queue: REPLY_MESSAGES_QUEUE }, 'задача очереди не той формы');
    return;
  }
  const { accountId, messageId } = data.data;
  try {
    await sendReply(accountId, messageId, deps);
  } catch (error) {
    const isLast = job.retryCount >= REPLY_MESSAGES_RETRY_LIMIT;
    deps.log.error({ err: error, messageId, retryCount: job.retryCount }, 'ответ не отправлен');
    if (isLast) {
      await withAccount(accountId, (tx) => finishReply(tx, accountId, messageId, 'failed'));
    }
    throw new ReplyJobError();
  }
}

async function sendReply(accountId: string, messageId: string, deps: ReplyWorkerDeps) {
  const prepared = await withAccount(accountId, async (tx) => {
    const reply = await readReplyToSend(tx, accountId, messageId);
    if (reply === undefined) {
      return undefined;
    }
    const bot = await readBotSecrets(tx, accountId, reply.clientBotId);
    return { reply, bot };
  });
  // Сообщения нет в этом аккаунте или оно уже не «отправляется» (повтор задачи).
  if (prepared === undefined) {
    return;
  }
  const { reply, bot } = prepared;
  // Бота отключили после ответа или площадка не Telegram (MAX позже): не отправляем.
  if (bot === undefined || bot.status !== 'active' || reply.platform !== 'telegram') {
    await finish(accountId, messageId, 'bot_disconnected');
    return;
  }
  let outcome: ReplyError | null = null;
  try {
    const token = deps.cipher.decrypt(bot.tokenEncrypted, tokenContext(reply.clientBotId));
    await sendTextWithRetry(
      deps.platforms.telegram,
      token,
      reply.messengerUserId,
      reply.text,
      deps.sleep,
    );
  } catch (error) {
    outcome = errorCodeOf(error);
    await onFailure(accountId, reply.clientBotId, outcome, error, deps);
  }
  await finish(accountId, messageId, outcome);
}

async function finish(accountId: string, messageId: string, error: ReplyError | null) {
  await withAccount(accountId, (tx) => finishReply(tx, accountId, messageId, error));
}

// Код причины для кабинета. Текст Telegram не читается (Т-13).
// 403: так Telegram отвечает, когда посетитель заблокировал бота (вживую проверить в TASK-026,
// в документации коды ошибок не перечислены). Остальные отказы и сеть: «failed» без повтора,
// чтобы не отправить посетителю одно сообщение дважды.
function errorCodeOf(error: unknown): ReplyError {
  if (error instanceof TokenDecryptError) {
    return 'bot_disconnected';
  }
  if (!(error instanceof PlatformError)) {
    return 'failed';
  }
  if (error.kind === 'unauthorized') {
    return 'bot_disconnected';
  }
  if (error.kind === 'rate_limited') {
    return 'rate_limited';
  }
  if (error.kind === 'rejected' && error.errorCode === 403) {
    return 'blocked';
  }
  return 'failed';
}

// Отозванный токен (401) или ключ шифрования сменился: бот disconnected (ТЗ 10).
async function onFailure(
  accountId: string,
  botId: string,
  code: ReplyError,
  error: unknown,
  deps: ReplyWorkerDeps,
): Promise<void> {
  if (code === 'bot_disconnected') {
    await withAccount(accountId, (tx) => setBotStatus(tx, accountId, botId, 'disconnected'));
  }
  deps.log.warn({ err: error, botId, code }, 'ответ посетителю не доставлен');
}
