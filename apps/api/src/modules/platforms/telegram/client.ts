import { z } from 'zod';
import { botTokenSchema, botUsernameSchema } from '@saas/shared';
import { PlatformError, type BotPlatform, type Webhook } from '../platform.ts';
import { parseTelegramEvent, telegramUpdateIdOf } from './updates.ts';

// Клиент Telegram Bot API для ботов клиентов (TASK-024). Только по официальной документации:
// https://core.telegram.org/bots/api, конспект docs/research/telegram-bot-api.md.
//
// Почему свой небольшой HTTP-клиент, а не grammY из стека ТЗ (решение TASK-024):
// - нужны четыре метода (getMe, setWebhook, deleteWebhook, sendMessage) и разбор события;
//   для этого хватает встроенного в Node 22 fetch, новой зависимости на сервере нет;
// - ошибки целиком под нашим контролем: в них не попадают адрес запроса с токеном,
//   текст Telegram и исходная ошибка (требование Т-13 docs/security/TASK-012.md);
// - клиент скрыт за интерфейсом «площадка», замена на grammY не затронет остальной код.
//
// Запрос по документации (раздел Making requests): POST https://api.telegram.org/bot<токен>/<метод>,
// параметры JSON. Ответ: { ok, result } или { ok: false, error_code, description, parameters }.

const API_BASE = 'https://api.telegram.org';

// Ждать ответа не дольше 10 с: иначе зависший запрос держал бы обработчик кабинета или очереди.
const TIMEOUT_MS = 10_000;

// Типы событий, которые нужны боту клиента: только сообщения (ТЗ 7.6). Остальное Telegram
// не присылает (параметр allowed_updates у setWebhook).
const ALLOWED_UPDATES = ['message'];

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type TelegramOptions = {
  // Подменяется в тестах заглушкой: тесты в сеть не ходят.
  fetch?: Fetch;
};

// Ответ Bot API. parameters.retry_after: сколько секунд ждать после 429 (ResponseParameters).
const responseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({
    ok: z.literal(false),
    error_code: z.number().int(),
    parameters: z.object({ retry_after: z.number().int().nonnegative().optional() }).optional(),
  }),
]);

// getMe возвращает BotFullInfo: id (до 52 бит, безопасно в number), username (необязательное).
const botInfoSchema = z.object({
  id: z.number().int().positive(),
  username: z.string().optional(),
});

export function createTelegramPlatform(options: TelegramOptions = {}): BotPlatform {
  const send = (token: string, method: string, params: object) =>
    callTelegram(options.fetch ?? fetch, token, method, params);

  return {
    platform: 'telegram',

    async getBot(token) {
      // 404: так Telegram отвечает на токен, которого нет. Для человека это тот же «неверный токен».
      const result = await send(token, 'getMe', {}).catch((error: unknown) => {
        throw error instanceof PlatformError && error.errorCode === 404
          ? new PlatformError('unauthorized', { errorCode: 404 })
          : error;
      });
      const info = botInfoSchema.safeParse(result);
      if (!info.success) {
        throw new PlatformError('unavailable');
      }
      const username = botUsernameSchema.safeParse(info.data.username);
      if (!username.success) {
        throw new PlatformError('rejected');
      }
      return { messengerBotId: String(info.data.id), username: username.data };
    },

    async setWebhook(token, webhook: Webhook) {
      await send(token, 'setWebhook', {
        url: webhook.url,
        secret_token: webhook.secret,
        allowed_updates: ALLOWED_UPDATES,
      });
    },

    async deleteWebhook(token) {
      await send(token, 'deleteWebhook', {});
    },

    async sendText(token, chatId, text) {
      // Без parse_mode: текст клиента уходит как текст, а не как разметка (ТЗ 11).
      await send(token, 'sendMessage', { chat_id: chatId, text });
    },

    updateIdOf: telegramUpdateIdOf,
    parseEvent: parseTelegramEvent,
  };
}

// Один вызов метода Bot API. Возвращает result или бросает PlatformError.
async function callTelegram(
  fetchFn: Fetch,
  token: string,
  method: string,
  params: object,
): Promise<unknown> {
  // Токен идёт в адрес запроса: косая черта или ? в нём увели бы запрос на другой адрес.
  // Токен не того вида Telegram всё равно не примет, поэтому это «неверный токен».
  if (!botTokenSchema.safeParse(token).success) {
    throw new PlatformError('unauthorized');
  }
  const body = await readResponse(() =>
    fetchFn(`${API_BASE}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }),
  );
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) {
    throw new PlatformError('unavailable');
  }
  if (parsed.data.ok) {
    return parsed.data.result;
  }
  throw errorOf(parsed.data.error_code, parsed.data.parameters?.retry_after);
}

// Тело ответа как JSON. Сбой сети, таймаут, не JSON: unavailable.
// Почему исходная ошибка отбрасывается: в тексте ошибки fetch бывает адрес запроса с токеном.
async function readResponse(request: () => Promise<Response>): Promise<unknown> {
  try {
    const response = await request();
    const body: unknown = await response.json();
    return body;
  } catch {
    throw new PlatformError('unavailable');
  }
}

// Код ошибки Telegram в вид ошибки площадки. По документации содержимое error_code может
// меняться, поэтому кроме 401 и 429 опираться на него не будем.
function errorOf(errorCode: number, retryAfter: number | undefined): PlatformError {
  if (errorCode === 401) {
    return new PlatformError('unauthorized', { errorCode });
  }
  if (errorCode === 429) {
    return new PlatformError('rate_limited', { errorCode, retryAfterSeconds: retryAfter ?? 1 });
  }
  return new PlatformError('rejected', { errorCode });
}
