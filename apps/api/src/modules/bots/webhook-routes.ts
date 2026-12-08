import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withAccount, withoutAccount, type Transaction } from '../../db/index.ts';
import { HttpError } from '../../http-error.ts';
import { PLATFORM_UPDATES_QUEUE } from '../../queue.ts';
import { RateLimiter, rateLimitKeyOfIp } from '../auth/rate-limiter.ts';
import { saveUpdate, type SavedUpdate } from '../platforms/updates.ts';
import { findAccountOfBot, readWebhookCheck } from './client-bots.ts';
import { defaultBotLimits, type BotsRuntime } from './runtime.ts';

// Вебхук бота клиента (ТЗ 7.6, 10; TASK-024): POST /api/webhooks/telegram/:botId.
// Без сессии и без CORS: запросы шлёт сервер Telegram, а не браузер, заголовков CORS
// здесь нет совсем. Свой плагин (src/api.ts): хуки кабинета (Origin, cookie) не действуют.
//
// Путь события (ТЗ 10):
// 1. Номер бота из адреса → аккаунт по указателю bot_webhooks (withoutAccount).
// 2. Под аккаунтом бота: заголовок X-Telegram-Bot-Api-Secret-Token сверяется с хешем
//    секрета за постоянное время. Нет бота, нет заголовка, не совпал: 401.
//    Секрет верный: предел частоты на бота (сверх него 429). Почему после секрета (TASK-027):
//    запросы без секрета не расходуют предел бота, и посторонний, знающий номер бота,
//    не закроет им настоящие события Telegram. До секрета действует только предел по IP.
//    Бот отключён: 200 без записи (Telegram не повторяет, событие не нужно).
// 3. Общая форма (объект с update_id). Не прошла: запись в журнал и 200, чтобы Telegram
//    не повторял заведомо негодное.
// 4. Запись в platform_updates. Повтор того же update_id: 200, без новой обработки.
// 5. Задача в очередь, ответ 200. Разбор идёт фоном (conversations/process-update.ts).

// Тело: одно событие Telegram. Текст до 4096 символов, подпись до 1024, плюс служебные поля;
// 256 КБ с большим запасом.
const BODY_LIMIT = 262_144;

// Секрет по документации setWebhook: 1-256 символов A-Z a-z 0-9 _ -.
const secretHeaderSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);

const paramsSchema = z.object({ botId: z.uuid() });

const unauthorized = () => new HttpError(401, 'unauthorized');

type Check = 'unauthorized' | 'limited' | 'ignored' | 'invalid' | SavedUpdate;

export function registerBotWebhookRoutes(hooks: FastifyInstance, runtime: BotsRuntime): void {
  const byIp = new RateLimiter(runtime.limits?.webhookByIp ?? defaultBotLimits.webhookByIp);
  const byBot = new RateLimiter(runtime.limits?.webhookByBot ?? defaultBotLimits.webhookByBot);

  // Тело читается строкой: JSON разбирается после проверки секрета. Почему: негодный JSON
  // от Fastify дал бы 400, и Telegram повторял бы его; по ТЗ 10 негодное получает 200.
  // Парсеры действуют только внутри этого плагина. text/plain со своим пределом 256 КБ
  // (TASK-027, security TASK-024): встроенный парсер Fastify читал бы до 1 МБ ещё до
  // проверки секрета. Остальные типы тела Fastify отклоняет сам (415).
  for (const contentType of ['application/json', 'text/plain']) {
    hooks.addContentTypeParser(
      contentType,
      { parseAs: 'string', bodyLimit: BODY_LIMIT },
      (_request, body, done) => done(null, body),
    );
  }

  // Предел по IP до всего остального, в том числе до чтения тела и базы.
  hooks.addHook('onRequest', async (request) => {
    if (!byIp.take(rateLimitKeyOfIp(request.ip))) {
      throw new HttpError(429, 'too_many_requests');
    }
  });

  hooks.post('/telegram/:botId', async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const secret = secretHeaderSchema.safeParse(request.headers['x-telegram-bot-api-secret-token']);
    if (!params.success || !secret.success) {
      throw unauthorized();
    }
    const botId = params.data.botId.toLowerCase();
    const accountId = await withoutAccount((tx) => findAccountOfBot(tx, botId));
    if (accountId === undefined) {
      throw unauthorized();
    }
    const check = await withAccount(accountId, (tx) =>
      receive(tx, runtime, byBot, { accountId, botId, secret: secret.data, body: request.body }),
    );
    if (check === 'unauthorized') {
      throw unauthorized();
    }
    if (check === 'limited') {
      throw new HttpError(429, 'too_many_requests');
    }
    if (check === 'invalid') {
      logInvalid(request, botId);
    }
    if (typeof check === 'object' && check.needsJob) {
      await runtime.queue.send(PLATFORM_UPDATES_QUEUE, { accountId, platformUpdateId: check.id });
    }
    return reply.code(200).send();
  });
}

type Incoming = { accountId: string; botId: string; secret: string; body: unknown };

async function receive(
  tx: Transaction,
  runtime: BotsRuntime,
  byBot: RateLimiter,
  incoming: Incoming,
): Promise<Check> {
  const bot = await readWebhookCheck(tx, incoming.accountId, incoming.botId);
  if (bot === undefined || !secretMatches(incoming.secret, bot.webhookSecretHash)) {
    return 'unauthorized';
  }
  // Ключ предела: номер существующего бота, и только после верного секрета.
  if (!byBot.take(incoming.botId)) {
    return 'limited';
  }
  if (bot.status !== 'active') {
    return 'ignored';
  }
  const payload = jsonOrUndefined(incoming.body);
  const updateId = runtime.platforms.telegram.updateIdOf(payload);
  if (updateId === null) {
    return 'invalid';
  }
  return saveUpdate(tx, incoming.accountId, {
    source: 'telegram',
    botId: incoming.botId,
    updateId,
    payload,
  });
}

// Сравнение за постоянное время: хеш присланного секрета с хешем в базе.
// Почему хеши, а не сами секреты: в базе только хеш (ТЗ 7.6), а у двух хешей SHA-256
// всегда одна длина, timingSafeEqual не выдаст длину секрета.
function secretMatches(secret: string, storedHash: string): boolean {
  const given = createHash('sha256').update(secret).digest();
  const stored = Buffer.from(storedHash, 'hex');
  return stored.length === given.length && timingSafeEqual(given, stored);
}

function jsonOrUndefined(body: unknown): unknown {
  if (typeof body !== 'string') {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed;
  } catch {
    return undefined;
  }
}

// Негодное событие в журнал: только номер бота, без тела (в нём переписка посетителя).
function logInvalid(request: FastifyRequest, botId: string): void {
  request.log.warn({ botId }, 'событие мессенджера не прошло проверку формы');
}
