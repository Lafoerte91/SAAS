import type { JobQueue } from '../../queue.ts';
import type { TokenCipher } from '../../token-cipher.ts';
import type { RateLimit } from '../auth/rate-limiter.ts';
import type { BotPlatforms } from '../platforms/platform.ts';

// Всё, что нужно ботам клиента на сервере (TASK-024). Собирает server.ts, тесты подставляют
// заглушку площадки и очереди. Нет этого объекта: боты выключены (не заданы ключ
// шифрования или публичный адрес), подключение отвечает 503 bots_disabled.
export type BotsRuntime = {
  cipher: TokenCipher;
  // Публичный адрес сервера без / на конце (PUBLIC_URL).
  publicUrl: string;
  platforms: BotPlatforms;
  queue: JobQueue;
  // Пределы частоты. Не заданы: значения по умолчанию (задают тесты).
  limits?: Partial<BotLimits>;
};

export type BotLimits = {
  // Попытки подключения бота на аккаунт: каждая это запросы к Telegram с токеном.
  connectsPerAccount: RateLimit;
  // Запросы вебхука с одного IP. Telegram шлёт события всех ботов с небольшого числа
  // адресов, поэтому предел высокий: он отсекает только явный поток мусора.
  webhookByIp: RateLimit;
  // Запросы вебхука на одного бота.
  webhookByBot: RateLimit;
  // Ответы менеджеров из кабинета на аккаунт (TASK-025). Каждый ответ это сообщение
  // через бота клиента; у Telegram предел около 1 сообщения в секунду в один чат.
  repliesPerAccount: RateLimit;
};

const MINUTE = 60_000;

export const defaultBotLimits: BotLimits = {
  connectsPerAccount: { limit: 10, windowMs: 60 * MINUTE },
  webhookByIp: { limit: 6000, windowMs: MINUTE },
  webhookByBot: { limit: 600, windowMs: MINUTE },
  repliesPerAccount: { limit: 60, windowMs: MINUTE },
};

// Адрес вебхука бота: свой у каждого бота, с его номером (ТЗ 7.6).
export function webhookUrl(publicUrl: string, botId: string): string {
  return `${publicUrl}${WEBHOOK_PREFIX}/telegram/${botId}`;
}

export const WEBHOOK_PREFIX = '/api/webhooks';
