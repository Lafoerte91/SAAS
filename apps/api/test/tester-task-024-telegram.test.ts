import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PlatformError } from '../src/modules/platforms/platform.ts';
import { createTelegramPlatform } from '../src/modules/platforms/telegram/client.ts';

// TASK-024, tester: разбор событий Telegram и ошибки клиента. В сеть не ходит:
// fetch заменён заглушкой.

const TOKEN = '110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

const offline = createTelegramPlatform({
  fetch: async () => {
    throw new Error('сеть в этом тесте не нужна');
  },
});

const user = { id: 42, is_bot: false, first_name: 'Анна' };
const privateChat = { id: 42, type: 'private', first_name: 'Анна' };

function update(message: Record<string, unknown>, key = 'message') {
  return {
    update_id: 1,
    [key]: { message_id: 1, date: 1795693057, chat: privateChat, from: user, ...message },
  };
}

describe('разбор: виды сообщений', () => {
  it('очень длинный текст (4096 символов) сохраняется целиком', () => {
    const text = 'я'.repeat(4096);

    expect(offline.parseEvent(update({ text }))).toEqual({
      type: 'message',
      chatId: '42',
      sender: { name: 'Анна', username: null },
      content: { type: 'text', text },
    });
  });

  it('эмодзи, юникод и управляющие символы: текст без изменений', () => {
    const text = 'Привет 👋🏽 👨‍👩‍👧 مرحبا 你好 ​\n\tконец';

    expect(offline.parseEvent(update({ text }))).toMatchObject({ content: { type: 'text', text } });
  });

  it('<script> в тексте: просто текст, без обработки', () => {
    const text = '<script>alert(document.cookie)</script>';

    expect(offline.parseEvent(update({ text }))).toMatchObject({ content: { type: 'text', text } });
  });

  it('пустой текст: текст, а не /start', () => {
    expect(offline.parseEvent(update({ text: '' }))).toMatchObject({
      content: { type: 'text', text: '' },
    });
  });

  it('/start с очень длинным и мусорным параметром: команда старта, параметр как есть', () => {
    const payload = `v_${'x'.repeat(5000)}<script>`;

    expect(offline.parseEvent(update({ text: `/start ${payload}` }))).toMatchObject({
      content: { type: 'start', payload },
    });
  });

  it('фото с одним размером: file_id этого размера, подписи нет', () => {
    expect(
      offline.parseEvent(update({ photo: [{ file_id: 'only', file_unique_id: 'o' }] })),
    ).toMatchObject({ content: { type: 'photo', fileRef: 'only', caption: null } });
  });

  it('фото пустым списком: событие не той формы, игнор', () => {
    expect(offline.parseEvent(update({ photo: [] }))).toEqual({ type: 'ignored' });
  });

  it.each(['video', 'video_note', 'audio', 'contact', 'venue', 'poll', 'dice', 'story'])(
    '%s: «другое» с видом вложения',
    (kind) => {
      expect(offline.parseEvent(update({ [kind]: {} }))).toMatchObject({
        content: { type: 'other', kind },
      });
    },
  );

  it('номер чата большой (52 бита): строкой без потери точности', () => {
    const id = 2 ** 52 - 1;

    expect(
      offline.parseEvent(
        update({ text: 'x', chat: { id, type: 'private' }, from: { ...user, id } }),
      ),
    ).toMatchObject({ chatId: String(id) });
  });
});

describe('разбор: события, которые не создают чат', () => {
  it.each([
    ['супергруппа', update({ text: 'x', chat: { id: -1001, type: 'supergroup', title: 'S' } })],
    ['канал (message в чате channel)', update({ text: 'x', chat: { id: -1002, type: 'channel' } })],
    [
      'пост канала (channel_post)',
      update({ text: 'x', chat: { id: -1002, type: 'channel' } }, 'channel_post'),
    ],
    ['правка поста канала', update({ text: 'x' }, 'edited_channel_post')],
    ['отредактированное сообщение', update({ text: 'x' }, 'edited_message')],
    ['callback_query', { update_id: 1, callback_query: { id: '1', from: user } }],
    ['неизвестный тип события', { update_id: 1, something_new: { a: 1 } }],
    ['только update_id', { update_id: 1 }],
    ['message null', { update_id: 1, message: null }],
    ['не объект', 'строка'],
    ['null', null],
    ['is_bot строкой', update({ text: 'x', from: { id: 1, is_bot: 'false' } })],
  ])('%s: ignored', (_name, payload) => {
    expect(offline.parseEvent(payload)).toEqual({ type: 'ignored' });
  });
});

describe('клиент: ошибки любого метода без токена', () => {
  const methods = [
    ['getBot', (p: ReturnType<typeof createTelegramPlatform>) => p.getBot(TOKEN)],
    [
      'setWebhook',
      (p: ReturnType<typeof createTelegramPlatform>) =>
        p.setWebhook(TOKEN, { url: 'https://api.example.test/h', secret: 's' }),
    ],
    ['deleteWebhook', (p: ReturnType<typeof createTelegramPlatform>) => p.deleteWebhook(TOKEN)],
    ['sendText', (p: ReturnType<typeof createTelegramPlatform>) => p.sendText(TOKEN, '1', 'x')],
  ] as const;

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

  function expectClean(error: PlatformError) {
    for (const view of [
      error.message,
      String(error.stack),
      inspect(error),
      JSON.stringify(error),
    ]) {
      expect(view).not.toContain('AAHdqTcv');
      expect(view).not.toContain('api.telegram.org');
    }
    expect(error.cause).toBeUndefined();
  }

  it.each(methods)(
    '%s: сбой сети с адресом в тексте: unavailable, без токена',
    async (_n, call) => {
      const platform = createTelegramPlatform({
        fetch: async (input) => {
          throw new TypeError(`connect ECONNREFUSED ${String(input)}`);
        },
      });

      const error = await caught(() => call(platform));

      expect(error.kind).toBe('unavailable');
      expectClean(error);
    },
  );

  it.each(methods)('%s: 401 с токеном в описании: unauthorized, без токена', async (_n, call) => {
    const platform = createTelegramPlatform({
      fetch: async () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 401, description: `Unauthorized ${TOKEN}` }),
          { status: 401 },
        ),
    });

    const error = await caught(() => call(platform));

    expect(error.kind).toBe('unauthorized');
    expectClean(error);
  });

  it.each(methods)('%s: 500 Telegram: rejected с кодом, без токена', async (_n, call) => {
    const platform = createTelegramPlatform({
      fetch: async () =>
        new Response(
          JSON.stringify({ ok: false, error_code: 500, description: `Internal ${TOKEN}` }),
          { status: 500 },
        ),
    });

    const error = await caught(() => call(platform));

    expect(error.errorCode).toBe(500);
    expectClean(error);
  });

  it('429 без retry_after: rate_limited, ждать 1 секунду', async () => {
    const platform = createTelegramPlatform({
      fetch: async () =>
        new Response(JSON.stringify({ ok: false, error_code: 429 }), { status: 429 }),
    });

    const error = await caught(() => platform.sendText(TOKEN, '1', 'x'));

    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterSeconds).toBe(1);
  });

  it('пустое тело ответа: unavailable', async () => {
    const platform = createTelegramPlatform({
      fetch: async () => new Response('', { status: 200 }),
    });

    expect((await caught(() => platform.sendText(TOKEN, '1', 'x'))).kind).toBe('unavailable');
  });

  it.each(['1:abc?x=1', `1:${'a'.repeat(30)}/..`, `${TOKEN}#`, ' ', ''])(
    'токен не того вида «%s»: запроса нет, unauthorized',
    async (token) => {
      const urls: string[] = [];
      const platform = createTelegramPlatform({
        fetch: async (input) => {
          urls.push(String(input));
          return new Response(JSON.stringify({ ok: true, result: true }));
        },
      });

      expect((await caught(() => platform.sendText(token, '1', 'x'))).kind).toBe('unauthorized');
      expect(urls).toEqual([]);
    },
  );
});
