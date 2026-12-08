import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { parseStartPayload } from '@saas/shared';
import { withAccount, type Transaction } from '../../db/index.ts';
import {
  PLATFORM_UPDATES_QUEUE,
  PLATFORM_UPDATES_RETRY_LIMIT,
  type JobWorkers,
  type QueuedJob,
} from '../../queue.ts';
import { TokenDecryptError, type TokenCipher } from '../../token-cipher.ts';
import { isSiteOfBot, readBotSecrets, setBotStatus, tokenContext } from '../bots/client-bots.ts';
import { PlatformError, type BotPlatforms, type MessageContent } from '../platforms/platform.ts';
import { sendTextWithRetry, type Sleep } from '../platforms/send.ts';
import {
  lockUnprocessedUpdate,
  markUpdateFailed,
  markUpdateProcessed,
} from '../platforms/updates.ts';
import { findActiveVisit } from '../widget/visits.ts';
import {
  addMessage,
  addVisitToConversation,
  findOrCreateConversation,
  type NewMessage,
} from './conversations.ts';

// Фоновый разбор события мессенджера (ТЗ 10, шаг 6; TASK-024).
// Личное сообщение посетителя: чат находится или создаётся, сообщение сохраняется.
// /start <код>: к чату добавляется визит; после /start бот отправляет приветствие.
// /start сохраняется служебной строкой истории (type start) со ссылкой на визит (TASK-025).
// Событие разбирается в одной транзакции с отметкой «разобрано»: повтор задачи
// не создаст второе сообщение. Приветствие уходит после фиксации, вне транзакции:
// запрос к Telegram не держит соединение с базой.

export type UpdateWorkerDeps = {
  platforms: BotPlatforms;
  cipher: TokenCipher;
  log: Pick<FastifyBaseLogger, 'error' | 'warn'>;
  // Пауза перед повтором после 429. В тестах подменяется, чтобы не ждать.
  sleep?: Sleep;
};

// Данные задачи: только номера (Т-12). Проверяются схемой: очередь видна любому запросу saas_app.
const jobDataSchema = z.object({ accountId: z.uuid(), platformUpdateId: z.uuid() });

// Ошибка задачи для pg-boss. Он сохраняет выброшенную ошибку в своей таблице целиком (Т-13),
// поэтому текст постоянный, без причины и подробностей.
export class UpdateJobError extends Error {
  override name = 'UpdateJobError';
  constructor() {
    super('событие не разобрано');
  }
}

// Код сбоя в platform_updates.error после всех повторов.
const FAILED_CODE = 'processing_failed';

export async function startUpdateWorker(
  workers: JobWorkers,
  deps: UpdateWorkerDeps,
): Promise<void> {
  await workers.work(PLATFORM_UPDATES_QUEUE, (job) => runUpdateJob(job, deps));
}

// Одна попытка задачи. Сбой: запись в журнал, на последней попытке ещё и код сбоя у события.
export async function runUpdateJob(job: QueuedJob, deps: UpdateWorkerDeps): Promise<void> {
  const data = jobDataSchema.safeParse(job.data);
  if (!data.success) {
    // Повтор не поможет: задача с чужими данными. Не бросаем, чтобы pg-boss её не повторял.
    deps.log.error({ queue: PLATFORM_UPDATES_QUEUE }, 'задача очереди не той формы');
    return;
  }
  try {
    await processPlatformUpdate(data.data.accountId, data.data.platformUpdateId, deps);
  } catch (error) {
    const isLast = job.retryCount >= PLATFORM_UPDATES_RETRY_LIMIT;
    deps.log.error(
      { err: error, platformUpdateId: data.data.platformUpdateId, retryCount: job.retryCount },
      isLast
        ? 'событие не разобрано, повторов больше не будет'
        : 'событие не разобрано, будет повтор',
    );
    if (isLast) {
      await withAccount(data.data.accountId, (tx) =>
        markUpdateFailed(tx, data.data.accountId, data.data.platformUpdateId, FAILED_CODE),
      );
    }
    throw new UpdateJobError();
  }
}

// Приветствие, которое нужно отправить после фиксации транзакции.
type Reply = {
  botId: string;
  conversationId: string;
  chatId: string;
  text: string;
  tokenEncrypted: string;
};

export async function processPlatformUpdate(
  accountId: string,
  platformUpdateId: string,
  deps: UpdateWorkerDeps,
): Promise<void> {
  const reply = await withAccount(accountId, (tx) =>
    handleUpdate(tx, accountId, platformUpdateId, deps),
  );
  if (reply !== undefined) {
    await sendWelcome(accountId, reply, deps);
  }
}

async function handleUpdate(
  tx: Transaction,
  accountId: string,
  platformUpdateId: string,
  deps: UpdateWorkerDeps,
): Promise<Reply | undefined> {
  // Нет события без отметки: уже разобрано другой задачей (или удалено).
  const update = await lockUnprocessedUpdate(tx, accountId, platformUpdateId);
  if (update === undefined) {
    return undefined;
  }
  const bot = await readBotSecrets(tx, accountId, update.botId);
  // Бот удалён или источник не Telegram (других пока нет): событие неизвестного вида, ТЗ 10.
  const event =
    bot !== undefined && update.source === 'telegram'
      ? deps.platforms.telegram.parseEvent(update.payload)
      : { type: 'ignored' as const };
  await markUpdateProcessed(tx, accountId, platformUpdateId);
  if (bot === undefined || event.type === 'ignored') {
    return undefined;
  }
  const conversationId = await findOrCreateConversation(tx, {
    accountId,
    clientBotId: update.botId,
    platform: bot.platform,
    messengerUserId: event.chatId,
    sender: event.sender,
  });
  if (event.content.type !== 'start') {
    await addMessage(tx, accountId, conversationId, incomingMessage(event.content));
    return undefined;
  }
  const visitId = await linkVisitFromStart(
    tx,
    accountId,
    update.botId,
    conversationId,
    event.content.payload,
  );
  await addMessage(tx, accountId, conversationId, {
    direction: 'in',
    type: 'start',
    text: null,
    fileRef: null,
    visitId,
  });
  // Отключённый бот не отвечает: вебхука у него нет, событие пришло раньше отключения.
  if (bot.status !== 'active') {
    return undefined;
  }
  return {
    botId: update.botId,
    conversationId,
    chatId: event.chatId,
    text: bot.welcomeText,
    tokenEncrypted: bot.tokenEncrypted,
  };
}

// /start <код> (ТЗ 7.5). Код визита в ссылке виджета идёт с приставкой v_ (ТЗ 6.4,
// parseStartPayload из TASK-017). Визит ищется только по (account_id, code) внутри аккаунта
// бота, не истёкший, и его сайт должен быть привязан к этому боту. Иначе чат «без источника»:
// строка визита не добавляется. Возвращает номер привязанного визита или null.
async function linkVisitFromStart(
  tx: Transaction,
  accountId: string,
  botId: string,
  conversationId: string,
  payload: string | null,
): Promise<string | null> {
  const start = parseStartPayload(payload);
  if (start?.kind !== 'visit') {
    return null;
  }
  const visit = await findActiveVisit(tx, accountId, start.code);
  if (visit === undefined || !(await isSiteOfBot(tx, accountId, botId, visit.siteId))) {
    return null;
  }
  await addVisitToConversation(tx, accountId, conversationId, visit.id);
  return visit.id;
}

// Сообщение посетителя для таблицы messages. Вложения без скачивания: только file_id.
function incomingMessage(content: Exclude<MessageContent, { type: 'start' }>): NewMessage {
  switch (content.type) {
    case 'text':
      return { direction: 'in', type: 'text', text: content.text, fileRef: null };
    case 'other':
      return { direction: 'in', type: 'other', text: `[вложение: ${content.kind}]`, fileRef: null };
    case 'document':
      return {
        direction: 'in',
        type: 'document',
        text: content.caption,
        fileRef: content.fileRef,
        fileName: content.fileName,
      };
    default:
      return {
        direction: 'in',
        type: content.type,
        text: content.caption,
        fileRef: content.fileRef,
      };
  }
}

// Приветствие после /start. Сбой отправки событие не возвращает в очередь: чат и визит
// уже записаны, повтор задачи их не изменит. Отозванный токен (401): статус бота
// disconnected (ТЗ 10). Остальное в журнал.
async function sendWelcome(accountId: string, reply: Reply, deps: UpdateWorkerDeps): Promise<void> {
  const platform = deps.platforms.telegram;
  try {
    const token = deps.cipher.decrypt(reply.tokenEncrypted, tokenContext(reply.botId));
    await sendTextWithRetry(platform, token, reply.chatId, reply.text, deps.sleep);
  } catch (error) {
    await onSendFailure(accountId, reply.botId, error, deps);
    return;
  }
  await withAccount(accountId, (tx) =>
    addMessage(tx, accountId, reply.conversationId, {
      direction: 'out',
      type: 'text',
      text: reply.text,
      fileRef: null,
      status: 'sent',
    }),
  );
}

async function onSendFailure(
  accountId: string,
  botId: string,
  error: unknown,
  deps: UpdateWorkerDeps,
): Promise<void> {
  const revoked =
    (error instanceof PlatformError && error.kind === 'unauthorized') ||
    error instanceof TokenDecryptError;
  if (revoked) {
    await withAccount(accountId, (tx) => setBotStatus(tx, accountId, botId, 'disconnected'));
  }
  deps.log.warn(
    { err: error, botId },
    revoked ? 'токен бота недействителен, бот отключён' : 'приветствие не отправлено',
  );
}
