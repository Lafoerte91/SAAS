import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  chatCursorSchema,
  sendReplyRequestSchema,
  type ChatDetailResponse,
  type ChatListResponse,
  type ChatMessagesResponse,
} from '@saas/shared';
import { HttpError } from '../../http-error.ts';
import { REPLY_MESSAGES_QUEUE } from '../../queue.ts';
import { RateLimiter } from '../auth/rate-limiter.ts';
import { withMember } from '../auth/with-member.ts';
import { findBot } from '../bots/client-bots.ts';
import { defaultBotLimits, type BotsRuntime } from '../bots/runtime.ts';
import { botOfChat, listChats, listMessages, markChatRead, readChat } from './chats.ts';
import { parseCursor } from './cursor.ts';
import { createReply, findReply, finishReply } from './replies.ts';

// Маршруты чатов в кабинете (ТЗ 7.5, 7.6, 7.10, решение В-11; TASK-025). Внутри /api
// (src/api.ts): там проверка Origin у изменяющих запросов и Cache-Control: no-store.
// Читать и отвечать может любой участник аккаунта (owner и member). Номер аккаунта только
// из сессии (withMember); чат другого аккаунта или несуществующий: 404.

// Тело ответа: текст до 4096 символов (до 4 байт на символ в UTF-8) и ключ повтора.
const replyRouteOptions = { bodyLimit: 32_768 };

const paramsSchema = z.object({ chatId: z.uuid() });
const querySchema = z.object({ cursor: chatCursorSchema.optional() });

const notFound = () => new HttpError(404, 'not_found');

export function registerChatRoutes(api: FastifyInstance, runtime: BotsRuntime | undefined): void {
  const replyLimiter = new RateLimiter(
    runtime?.limits?.repliesPerAccount ?? defaultBotLimits.repliesPerAccount,
  );

  api.get('/chats', async (request): Promise<ChatListResponse> => {
    const cursor = cursorFromQuery(request);
    const page = await withMember(request, (tx, member) => listChats(tx, member.accountId, cursor));
    return { chats: page.items, nextCursor: page.nextCursor };
  });

  api.get('/chats/:chatId', async (request): Promise<ChatDetailResponse> => {
    const chatId = chatIdFromParams(request);
    const detail = await withMember(request, (tx, member) =>
      readChat(tx, member.accountId, chatId),
    );
    if (detail === undefined) {
      throw notFound();
    }
    return detail;
  });

  api.get('/chats/:chatId/messages', async (request): Promise<ChatMessagesResponse> => {
    const chatId = chatIdFromParams(request);
    const cursor = cursorFromQuery(request);
    const page = await withMember(request, (tx, member) =>
      listMessages(tx, member.accountId, chatId, cursor),
    );
    if (page === undefined) {
      throw notFound();
    }
    return { messages: page.items, nextCursor: page.nextCursor };
  });

  api.post('/chats/:chatId/read', async (request, reply) => {
    const chatId = chatIdFromParams(request);
    const marked = await withMember(request, (tx, member) =>
      markChatRead(tx, member.accountId, chatId),
    );
    if (!marked) {
      throw notFound();
    }
    return reply.code(204).send();
  });

  api.post('/chats/:chatId/messages', replyRouteOptions, (request, reply) =>
    sendReply(request, reply, runtime, replyLimiter),
  );
}

// Ответ менеджера (решение В-11). Порядок:
// 1. Тело по схеме: текст 1–4096 символов, ключ повтора. Номер чата только из адреса,
//    чат Telegram (chat_id) только из базы своего аккаунта.
// 2. Чат своего аккаунта.
// 3. Тот же ключ повтора уже записан: это повтор того же ответа, ответ 200 с уже записанным
//    сообщением. Предел не расходуется, бот не проверяется (TASK-027): повтор после сбоя сети
//    не должен ни упираться в предел, ни получать 409, если бота отключили после отправки.
// 4. Предел частоты на аккаунт, бот подключён.
// 5. Сообщение «отправляется» в базе. Гонка двух одинаковых запросов: вставка с тем же ключом
//    ничего не создаёт (ON CONFLICT), второй получает уже записанное, ответ 200.
// 6. Задача очереди: отправит фоновый обработчик (send-reply.ts).
async function sendReply(
  request: FastifyRequest,
  reply: FastifyReply,
  runtime: BotsRuntime | undefined,
  limiter: RateLimiter,
) {
  const chatId = chatIdFromParams(request);
  const body = sendReplyRequestSchema.parse(request.body);
  if (runtime === undefined) {
    throw new HttpError(503, 'bots_disabled');
  }
  const result = await withMember(request, async (tx, member) => {
    const botId = await botOfChat(tx, member.accountId, chatId);
    if (botId === undefined) {
      throw notFound();
    }
    const repeated = await findReply(tx, member.accountId, chatId, body.clientKey);
    if (repeated !== undefined) {
      return { message: repeated, created: false, accountId: member.accountId };
    }
    // Внутри работы: ключ предела это аккаунт из сессии, он известен только здесь.
    if (!limiter.take(member.accountId)) {
      throw new HttpError(429, 'too_many_requests');
    }
    if ((await findBot(tx, member.accountId, botId))?.status !== 'active') {
      throw new HttpError(409, 'bot_disconnected');
    }
    const created = await createReply(tx, member.accountId, chatId, body.text, body.clientKey);
    return { ...created, accountId: member.accountId };
  });
  if (!result.created) {
    return reply.code(200).send({ message: result.message });
  }
  const failed = await enqueue(request, runtime, result.accountId, result.message.id);
  return reply.code(201).send({ message: failed ?? result.message });
}

// Поставить задачу отправки. Очередь недоступна: сообщение сразу «ошибка», чтобы оно
// не висело «отправляется» без задачи; менеджер увидит ошибку и отправит снова.
async function enqueue(
  request: FastifyRequest,
  runtime: BotsRuntime,
  accountId: string,
  messageId: string,
) {
  try {
    await runtime.queue.send(REPLY_MESSAGES_QUEUE, { accountId, messageId });
    return undefined;
  } catch (error) {
    request.log.error({ err: error, messageId }, 'ответ не поставлен в очередь');
    return withMember(request, (tx, member) =>
      finishReply(tx, member.accountId, messageId, 'failed'),
    );
  }
}

function cursorFromQuery(request: FastifyRequest) {
  const { cursor } = querySchema.parse(request.query);
  return cursor === undefined ? undefined : parseCursor(cursor);
}

// Номер чата из адреса. Не UUID: 404, как у чужого чата.
function chatIdFromParams(request: FastifyRequest): string {
  const parsed = paramsSchema.safeParse(request.params);
  if (!parsed.success) {
    throw notFound();
  }
  return parsed.data.chatId.toLowerCase();
}
