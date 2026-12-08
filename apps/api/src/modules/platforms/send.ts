import { setTimeout as wait } from 'node:timers/promises';
import { PlatformError, type BotPlatform } from './platform.ts';

// Отправка текста с повтором после 429 (ТЗ 10: «мессенджер ответил 429 — ожидание указанного
// числа секунд, повтор»). Число секунд берётся из ответа (retry_after), в код не зашито:
// вживую Telegram просил 35 с (docs/research/telegram-bot-api.md, «Проверено вживую»).

export type Sleep = (ms: number) => Promise<void>;

// Попыток всего: первая и два повтора. Дольше минуты не ждём: обработчик очереди держит
// задачу, а сообщение посетителя к этому времени уже сохранено. Отказ уходит в журнал.
const MAX_ATTEMPTS = 3;
const MAX_WAIT_SECONDS = 60;

export async function sendTextWithRetry(
  platform: BotPlatform,
  token: string,
  chatId: string,
  text: string,
  sleep: Sleep = (ms) => wait(ms),
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await platform.sendText(token, chatId, text);
      return;
    } catch (error) {
      const seconds = error instanceof PlatformError ? error.retryAfterSeconds : undefined;
      const canWait =
        error instanceof PlatformError &&
        error.kind === 'rate_limited' &&
        seconds !== undefined &&
        seconds <= MAX_WAIT_SECONDS &&
        attempt < MAX_ATTEMPTS;
      if (!canWait) {
        throw error;
      }
      await sleep(seconds * 1000);
    }
  }
}
