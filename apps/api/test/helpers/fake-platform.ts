import { randomBytes } from 'node:crypto';
import type { BotIdentity, BotPlatform, Webhook } from '../../src/modules/platforms/platform.ts';
import { PlatformError } from '../../src/modules/platforms/platform.ts';
import { createTelegramPlatform } from '../../src/modules/platforms/telegram/client.ts';
import type { BotsRuntime } from '../../src/modules/bots/runtime.ts';
import type { JobData, JobQueue } from '../../src/queue.ts';
import { Secret } from '../../src/secret.ts';
import { TokenCipher } from '../../src/token-cipher.ts';

// Заглушки для тестов ботов (TASK-024): площадка Telegram без сети и очередь в памяти.
// Разбор событий настоящий (из клиента Telegram): он сеть не трогает.

export type PlatformCall =
  | { method: 'getBot'; token: string }
  | { method: 'setWebhook'; token: string; webhook: Webhook }
  | { method: 'deleteWebhook'; token: string }
  | { method: 'sendText'; token: string; chatId: string; text: string };

export class FakeTelegram implements BotPlatform {
  readonly platform = 'telegram' as const;
  readonly calls: PlatformCall[] = [];
  // Бот по токену. Токена нет в списке: Telegram отвечает 401.
  readonly bots = new Map<string, BotIdentity>();
  // Следующие ответы с ошибкой по методу (по одной на вызов).
  readonly failures: Partial<Record<PlatformCall['method'], PlatformError[]>> = {};

  readonly #real = createTelegramPlatform({
    fetch: async () => {
      throw new Error('сеть в тестах не используется');
    },
  });

  updateIdOf = (payload: unknown) => this.#real.updateIdOf(payload);
  parseEvent = (payload: unknown) => this.#real.parseEvent(payload);

  async getBot(token: string): Promise<BotIdentity> {
    this.calls.push({ method: 'getBot', token });
    this.#failIfAsked('getBot');
    const bot = this.bots.get(token);
    if (bot === undefined) {
      throw new PlatformError('unauthorized', { errorCode: 401 });
    }
    return bot;
  }

  async setWebhook(token: string, webhook: Webhook): Promise<void> {
    this.calls.push({ method: 'setWebhook', token, webhook });
    this.#failIfAsked('setWebhook');
  }

  async deleteWebhook(token: string): Promise<void> {
    this.calls.push({ method: 'deleteWebhook', token });
    this.#failIfAsked('deleteWebhook');
  }

  async sendText(token: string, chatId: string, text: string): Promise<void> {
    this.calls.push({ method: 'sendText', token, chatId, text });
    this.#failIfAsked('sendText');
  }

  // Последний вебхук, поставленный боту с этим токеном.
  webhookOf(token: string): Webhook | undefined {
    const calls = this.calls.filter(
      (call): call is Extract<PlatformCall, { method: 'setWebhook' }> =>
        call.method === 'setWebhook' && call.token === token,
    );
    return calls.at(-1)?.webhook;
  }

  #failIfAsked(method: PlatformCall['method']): void {
    const error = this.failures[method]?.shift();
    if (error !== undefined) {
      throw error;
    }
  }
}

export class MemoryQueue implements JobQueue {
  readonly sent: { name: string; data: JobData }[] = [];
  failNext = false;

  async send(name: string, data: JobData): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('очередь недоступна');
    }
    this.sent.push({ name, data });
  }
}

let tokenCounter = 0;

// Новый токен вида Telegram и бот к нему в заглушке.
export function newBotToken(telegram: FakeTelegram, username?: string): string {
  tokenCounter += 1;
  const messengerBotId = String(7_000_000_000 + tokenCounter);
  const token = `${messengerBotId}:AAH${randomBytes(24).toString('base64url')}`;
  telegram.bots.set(token, { messengerBotId, username: username ?? `shop${tokenCounter}_bot` });
  return token;
}

export const testCipherKey = new Secret(randomBytes(32).toString('hex'));

export type FakeBotsRuntime = BotsRuntime & {
  platforms: { telegram: FakeTelegram };
  queue: MemoryQueue;
};

export function fakeBotsRuntime(limits: BotsRuntime['limits'] = {}): FakeBotsRuntime {
  return {
    cipher: new TokenCipher(testCipherKey),
    publicUrl: 'https://api.example.test',
    platforms: { telegram: new FakeTelegram() },
    queue: new MemoryQueue(),
    limits,
  };
}
