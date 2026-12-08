import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PlatformError } from '../src/modules/platforms/platform.ts';
import { createTelegramPlatform } from '../src/modules/platforms/telegram/client.ts';

// TASK-024: клиент Telegram Bot API (https://core.telegram.org/bots/api). В сеть не ходит:
// вместо fetch заглушка, которая записывает запросы и отвечает как Telegram.

const TOKEN = '110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

type Sent = { url: string; method: string | undefined; body: unknown };

function fakeTelegram(reply: (method: string) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetchStub = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    sent.push({
      url,
      method: init?.method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return reply(url.slice(url.lastIndexOf('/') + 1));
  };
  return { sent, platform: createTelegramPlatform({ fetch: fetchStub }) };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ok = (result: unknown) => json({ ok: true, result });

async function caught(run: () => Promise<unknown>): Promise<PlatformError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof PlatformError) {
      return error;
    }
    throw error;
  }
  throw new Error('ошибки не было');
}

function expectNoToken(error: PlatformError) {
  expect(error.message).not.toContain(TOKEN);
  expect(String(error.stack)).not.toContain(TOKEN);
  expect(inspect(error)).not.toContain('AAHdqTcv');
  expect(JSON.stringify(error)).not.toContain('AAHdqTcv');
  expect(error.cause).toBeUndefined();
}

describe('клиент Telegram: запросы', () => {
  it('getMe: POST на api.telegram.org/bot<токен>/getMe, номер и имя из ответа', async () => {
    const { sent, platform } = fakeTelegram(() =>
      ok({ id: 7000000001, is_bot: true, first_name: 'Магазин', username: 'shop_bot' }),
    );

    expect(await platform.getBot(TOKEN)).toEqual({
      messengerBotId: '7000000001',
      username: 'shop_bot',
    });
    expect(sent).toEqual([
      { url: `https://api.telegram.org/bot${TOKEN}/getMe`, method: 'POST', body: {} },
    ]);
  });

  it('setWebhook: адрес, секрет, только нужные типы событий', async () => {
    const { sent, platform } = fakeTelegram(() => ok(true));

    await platform.setWebhook(TOKEN, { url: 'https://api.example.test/hook', secret: 'S_-1' });

    expect(sent[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/setWebhook`);
    expect(sent[0]?.body).toEqual({
      url: 'https://api.example.test/hook',
      secret_token: 'S_-1',
      allowed_updates: ['message'],
    });
  });

  it('deleteWebhook и sendMessage: текст как текст, без parse_mode', async () => {
    const { sent, platform } = fakeTelegram((method) =>
      method === 'sendMessage'
        ? ok({ message_id: 1, date: 1, chat: { id: 5, type: 'private' } })
        : ok(true),
    );

    await platform.deleteWebhook(TOKEN);
    await platform.sendText(TOKEN, '5', '<b>Привет</b> *мир*');

    expect(sent.map((item) => item.url.split('/').pop())).toEqual(['deleteWebhook', 'sendMessage']);
    expect(sent[1]?.body).toEqual({ chat_id: '5', text: '<b>Привет</b> *мир*' });
  });
});

describe('клиент Telegram: ошибки без токена', () => {
  it('401 (токен отозван или неверен): unauthorized', async () => {
    const { platform } = fakeTelegram(() =>
      json({ ok: false, error_code: 401, description: 'Unauthorized' }, 401),
    );

    const error = await caught(() => platform.getBot(TOKEN));

    expect(error.kind).toBe('unauthorized');
    expectNoToken(error);
  });

  it('404 на getMe (неверный токен): unauthorized', async () => {
    const { platform } = fakeTelegram(() =>
      json({ ok: false, error_code: 404, description: 'Not Found' }, 404),
    );

    expect((await caught(() => platform.getBot(TOKEN))).kind).toBe('unauthorized');
  });

  it('429: rate_limited с retry_after из ответа', async () => {
    const { platform } = fakeTelegram(() =>
      json(
        {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 35',
          parameters: { retry_after: 35 },
        },
        429,
      ),
    );

    const error = await caught(() => platform.sendText(TOKEN, '5', 'x'));

    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterSeconds).toBe(35);
  });

  it('другой отказ (400, 403): rejected с кодом, без текста Telegram', async () => {
    const { platform } = fakeTelegram(() =>
      json({ ok: false, error_code: 403, description: `Forbidden: bot ${TOKEN}` }, 403),
    );

    const error = await caught(() => platform.sendText(TOKEN, '5', 'x'));

    expect(error.kind).toBe('rejected');
    expect(error.errorCode).toBe(403);
    expectNoToken(error);
  });

  it('сеть недоступна: unavailable, текст ошибки fetch с адресом не попадает', async () => {
    const platform = createTelegramPlatform({
      fetch: async (input) => {
        throw new TypeError(`fetch failed ${String(input)}`);
      },
    });

    const error = await caught(() => platform.getBot(TOKEN));

    expect(error.kind).toBe('unavailable');
    expectNoToken(error);
  });

  it('ответ не JSON или не той формы: unavailable', async () => {
    const { platform } = fakeTelegram(() => new Response('<html>502</html>', { status: 502 }));
    expect((await caught(() => platform.getBot(TOKEN))).kind).toBe('unavailable');

    const second = fakeTelegram(() => ok({ id: 'не число', is_bot: true, username: 'shop_bot' }));
    expect((await caught(() => second.platform.getBot(TOKEN))).kind).toBe('unavailable');
  });

  it('у бота нет имени или имя не того вида: rejected', async () => {
    const { platform } = fakeTelegram(() => ok({ id: 1, is_bot: true, first_name: 'Бот' }));
    expect((await caught(() => platform.getBot(TOKEN))).kind).toBe('rejected');

    const second = fakeTelegram(() =>
      ok({ id: 1, is_bot: true, first_name: 'Бот', username: 'bad/name' }),
    );
    expect((await caught(() => second.platform.getBot(TOKEN))).kind).toBe('rejected');
  });

  it('токен не того вида в адрес не попадает: запроса нет', async () => {
    const { sent, platform } = fakeTelegram(() => ok(true));

    const error = await caught(() => platform.getBot('1:abc/../../x'));

    expect(error.kind).toBe('unauthorized');
    expect(sent).toEqual([]);
  });
});
