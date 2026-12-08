import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import type { ChatMessage, ChatSummary, ChatVisit } from '@saas/shared';
import { messageText, safeHttpUrl, visitSource } from '../src/chat-format.ts';
import { forgetSession } from '../src/session.ts';
import { ACCOUNT_A, fakeServer, meWith, type FakeHandler } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-025 (tester): страницы «Чаты» и чат. Разметка и опасные адреса от посетителя,
// опрос новых сообщений (скрытая вкладка, уход со страницы, повторы, сбои), отправка ответа.
// Сервер заменён заглушкой fetch.

const CHAT_ID = '77777777-7777-4777-8777-777777777777';
const VISIT_ID = '88888888-8888-4888-8888-888888888888';
const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';

let idCounter = 0;
function nextId(): string {
  idCounter += 1;
  return `aaaaaaaa-9999-4999-8999-${String(idCounter).padStart(12, '0')}`;
}

function message(change: Partial<ChatMessage> = {}): ChatMessage {
  const id = nextId();
  return {
    id,
    direction: 'in',
    type: 'text',
    text: 'Здравствуйте',
    fileName: null,
    status: null,
    error: null,
    visitId: null,
    createdAt: new Date(Date.UTC(2026, 11, 8, 10, 0, 0, idCounter)).toISOString(),
    ...change,
  };
}

function visit(change: Partial<ChatVisit> = {}): ChatVisit {
  return {
    id: VISIT_ID,
    siteDomain: 'site.ru',
    landingUrl: 'https://site.ru/',
    pageUrl: 'https://site.ru/price',
    referrer: 'https://ya.ru/search',
    utmSource: 'yandex',
    utmMedium: 'cpc',
    utmCampaign: 'зима',
    utmContent: 'баннер',
    utmTerm: 'доставка',
    yclid: '777',
    clientId: '1700000000123456789',
    createdAt: '2026-12-08T09:59:00.000Z',
    ...change,
  };
}

function chat(change: Partial<ChatSummary> = {}): ChatSummary {
  return {
    id: CHAT_ID,
    platform: 'telegram',
    botUsername: 'shop_bot',
    visitorName: 'Анна',
    visitorUsername: 'anna_li',
    lastMessage: message({ text: 'Сколько стоит доставка?' }),
    lastMessageAt: '2026-12-08T10:00:00.000Z',
    hasUnread: true,
    lastVisit: visit(),
    ...change,
  };
}

function server(extra: Record<string, FakeHandler> = {}) {
  return fakeServer({
    'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
    'GET /api/chats': () => ({ body: { chats: [chat()], nextCursor: null } }),
    [`GET /api/chats/${CHAT_ID}`]: () => ({
      body: { chat: chat(), botActive: true, visits: [visit()] },
    }),
    [`GET /api/chats/${CHAT_ID}/messages`]: () => ({
      body: { messages: [message()], nextCursor: null },
    }),
    [`POST /api/chats/${CHAT_ID}/read`]: () => ({ status: 200 }),
    ...extra,
  });
}

const injected = () => document.querySelectorAll('main img, main script, main iframe').length;
const messagesPath = `/api/chats/${CHAT_ID}/messages`;
const polls = (requests: { method: string; path: string }[]) =>
  requests.filter((r) => r.method === 'GET' && r.path === messagesPath).length;

beforeAll(async () => {
  await import('../src/pages/ChatsPage.vue');
  await import('../src/pages/ChatPage.vue');
}, 60_000);

beforeEach(() => {
  forgetSession();
});

afterEach(() => {
  closeApps();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('разметка от посетителя выводится текстом', () => {
  it('страница чата: имя собеседника, текст, подпись, имя файла, сайт в строке /start', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: {
          chat: chat({ visitorName: XSS }),
          botActive: true,
          visits: [visit({ siteDomain: XSS, utmSource: XSS })],
        },
      }),
      [`GET ${messagesPath}`]: () => ({
        body: {
          messages: [
            message({ direction: 'out', text: XSS, status: 'sent' }),
            message({ type: 'document', text: XSS, fileName: `${XSS}.pdf` }),
            message({ type: 'photo', text: XSS }),
            message({ type: 'start', text: null, visitId: VISIT_ID }),
          ],
          nextCursor: null,
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('h1').text()).toBe(XSS);
    const lines = wrapper.findAll('[data-test="message"]').map((line) => line.text());
    expect(lines.join('\n')).toContain(`[файл: ${XSS}.pdf] ${XSS}`);
    expect(lines.join('\n')).toContain(`[фото] ${XSS}`);
    expect(lines.join('\n')).toContain(`Посетитель начал чат · ${XSS}, ${XSS}`);
    expect(injected()).toBe(0);
  });

  it('список: имя файла в последнем сообщении и referrer-источник с разметкой', async () => {
    server({
      'GET /api/chats': () => ({
        body: {
          chats: [
            chat({
              lastMessage: message({ type: 'document', text: null, fileName: XSS }),
              lastVisit: visit({ utmSource: null, referrer: XSS, siteDomain: XSS }),
            }),
          ],
          nextCursor: null,
        },
      }),
    });
    const { wrapper } = await openApp('/chats');

    const row = wrapper.find('[data-test="chat-row"]').text();
    expect(row).toContain(`[файл: ${XSS}]`);
    // referrer не адрес: показан как есть, текстом.
    expect(row).toContain(XSS);
    expect(injected()).toBe(0);
  });

  it('«Откуда пришёл»: разметка в referrer, UTM, yclid, ClientID и адресах — текстом', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: {
          chat: chat(),
          botActive: true,
          visits: [
            visit({
              landingUrl: XSS,
              pageUrl: `https://site.ru/?q=${XSS}`,
              referrer: XSS,
              utmSource: XSS,
              utmMedium: XSS,
              utmContent: XSS,
              utmTerm: XSS,
              yclid: XSS,
              clientId: XSS,
            }),
          ],
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const block = wrapper.find('[data-test="visit"]');
    expect(block.text().split(XSS).length - 1).toBeGreaterThanOrEqual(8);
    expect(injected()).toBe(0);
    // Адрес http(s) с разметкой в запросе — ссылка, но разметка в href закодирована.
    const link = block.find('a');
    expect(link.exists()).toBe(true);
    expect(link.attributes('href')).not.toContain('<');
    // TASK-027: текст ссылки это тот же разобранный адрес, что и href (разметка закодирована).
    expect(link.text()).toBe(link.attributes('href'));
    expect(link.text()).not.toContain('<');
  });
});

describe('опасные адреса не становятся ссылками', () => {
  const dangerous = [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//evil.example/x',
    'ftp://site.ru/',
  ];

  it.each(dangerous)('safeHttpUrl(%j) = null', (value) => {
    expect(safeHttpUrl(value)).toBeNull();
  });

  it.each(['https://site.ru/', 'http://site.ru/a?b=c#d', 'HTTPS://SITE.RU/'])(
    'safeHttpUrl(%j): адрес http(s)',
    (value) => {
      expect(safeHttpUrl(value)?.protocol).toMatch(/^https?:$/);
    },
  );

  it('на странице: ни одной ссылки javascript:/data:/vbscript:, значения видны текстом', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: {
          chat: chat(),
          botActive: true,
          visits: [
            visit({ id: nextId(), landingUrl: dangerous[0] ?? '', pageUrl: dangerous[4] ?? '' }),
            visit({ id: nextId(), landingUrl: dangerous[1] ?? '', pageUrl: dangerous[5] ?? '' }),
            visit({ id: nextId(), referrer: dangerous[3] ?? '', pageUrl: dangerous[2] ?? '' }),
          ],
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const hrefs = wrapper
      .findAll('[data-test="visit"] a')
      .map((link) => (link.attributes('href') ?? '').toLowerCase());
    for (const href of hrefs) {
      expect(href).toMatch(/^https?:\/\//);
    }
    expect(wrapper.find('[data-test="visit"]').text()).toContain('javascript:alert(1)');
    expect(wrapper.text()).toContain('data:text/html');
  });

  it('все ссылки визитов: target _blank и rel noopener noreferrer', async () => {
    server();
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const links = wrapper.findAll('[data-test="visit"] a');
    expect(links.length).toBe(3);
    for (const link of links) {
      expect(link.attributes('target')).toBe('_blank');
      expect(link.attributes('rel')).toBe('noopener noreferrer');
    }
  });

  it('источник по referrer: домен только у http(s), иначе строка как есть', () => {
    expect(visitSource(visit({ utmSource: null, referrer: 'https://ya.ru/search?q=1' }))).toBe(
      'ya.ru',
    );
    expect(visitSource(visit({ utmSource: null, referrer: 'javascript:alert(1)' }))).toBe(
      'javascript:alert(1)',
    );
    expect(visitSource(visit({ utmSource: null, referrer: null }))).toBe('прямой заход');
    expect(visitSource(null)).toBe('без источника');
  });

  it('строка вложения: тип и имя файла', () => {
    expect(messageText(message({ type: 'document', text: null, fileName: null }))).toBe('[файл]');
    expect(messageText(message({ type: 'voice', text: '' }))).toBe('[голосовое]');
    expect(messageText(message({ type: 'other', text: '[вложение: sticker]' }))).toBe(
      '[вложение: sticker]',
    );
  });
});

describe('опрос новых сообщений', () => {
  it('одни и те же сообщения в каждом опросе: на экране без повторов', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const same = [message({ text: 'два' }), message({ text: 'раз' })];
    server({ [`GET ${messagesPath}`]: () => ({ body: { messages: same, nextCursor: null } }) });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    for (let index = 0; index < 4; index += 1) {
      vi.advanceTimersByTime(5000);
      await flushPromises();
    }

    expect(wrapper.findAll('[data-test="message"]')).toHaveLength(2);
  });

  it('отправленный ответ, затем тот же ответ в опросе: одна строка, статус обновлён', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const question = message({ text: 'вопрос' });
    const sending = message({ direction: 'out', text: 'ответ', status: 'sending' });
    let page: ChatMessage[] = [question];
    server({
      [`GET ${messagesPath}`]: () => ({ body: { messages: page, nextCursor: null } }),
      [`POST ${messagesPath}`]: () => ({ status: 201, body: { message: sending } }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);
    await wrapper.find('[data-test="reply-text"]').setValue('ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-test="delivery"]').text()).toContain('Отправляется');

    page = [{ ...sending, status: 'failed', error: 'blocked' }, question];
    vi.advanceTimersByTime(5000);
    await flushPromises();

    const lines = wrapper.findAll('[data-test="message"]');
    expect(lines).toHaveLength(2);
    expect(wrapper.find('[data-test="delivery"]').text()).toContain('заблокировал бота');
    expect(wrapper.find('[data-test="delivery"]').classes()).toContain('failed');
  });

  it('сбой опроса (500 и обрыв сети): страница цела, ошибки не видно, следующий опрос работает', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let mode: 'ok' | 'error' | 'network' = 'ok';
    const first = message({ text: 'первое' });
    const later = message({ text: 'после сбоя' });
    server();
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if ((init.method ?? 'GET') === 'GET' && path === messagesPath) {
          if (mode === 'error') {
            return new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 });
          }
          if (mode === 'network') {
            throw new TypeError('Failed to fetch');
          }
          return new Response(JSON.stringify({ messages: [first], nextCursor: null }), {
            status: 200,
          });
        }
        return original(path, init);
      }),
    );
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);
    expect(wrapper.findAll('[data-test="message"]')).toHaveLength(1);

    mode = 'error';
    vi.advanceTimersByTime(5000);
    await flushPromises();
    mode = 'network';
    vi.advanceTimersByTime(5000);
    await flushPromises();

    expect(wrapper.find('[data-test="page-error"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="message"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="reply-form"]').exists()).toBe(true);

    mode = 'ok';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if ((init.method ?? 'GET') === 'GET' && path === messagesPath) {
          return new Response(JSON.stringify({ messages: [later, first], nextCursor: null }), {
            status: 200,
          });
        }
        return original(path, init);
      }),
    );
    vi.advanceTimersByTime(5000);
    await flushPromises();

    expect(wrapper.findAll('[data-test="message"]').map((m) => m.text())).toEqual([
      expect.stringContaining('первое'),
      expect.stringContaining('после сбоя'),
    ]);
  });

  it('вкладку снова открыли: опрос сразу, не дожидаясь таймера', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const requests = server();
    await openApp(`/chats/${CHAT_ID}`);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.advanceTimersByTime(20_000);
    await flushPromises();
    const before = polls(requests);

    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();

    expect(polls(requests)).toBe(before + 1);
  });

  it('событие visibilitychange при скрытой вкладке: запроса нет', async () => {
    const requests = server();
    await openApp(`/chats/${CHAT_ID}`);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const before = polls(requests);

    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();

    expect(polls(requests)).toBe(before);
  });

  it('после ухода со страницы: ни таймер, ни visibilitychange не опрашивают', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const requests = server();
    const { router } = await openApp(`/chats/${CHAT_ID}`);
    await router.push('/chats');
    await flushPromises();
    const before = polls(requests);

    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(polls(requests)).toBe(before);
  });

  it('медленный ответ опроса: следующий тик не шлёт второй запрос параллельно', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    server();
    const original = globalThis.fetch;
    let pending = 0;
    let release: () => void = () => undefined;
    let slow = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if (slow && (init.method ?? 'GET') === 'GET' && path === messagesPath) {
          pending += 1;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return new Response(JSON.stringify({ messages: [], nextCursor: null }), { status: 200 });
        }
        return original(path, init);
      }),
    );
    await openApp(`/chats/${CHAT_ID}`);
    slow = true;

    vi.advanceTimersByTime(5000);
    await flushPromises();
    vi.advanceTimersByTime(5000);
    await flushPromises();
    vi.advanceTimersByTime(5000);
    await flushPromises();

    expect(pending).toBe(1);
    release();
    await flushPromises();
  });

  it('новое входящее в опросе: чат отмечается просмотренным', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let page = [message({ text: 'раз' })];
    const requests = server({
      [`GET ${messagesPath}`]: () => ({ body: { messages: page, nextCursor: null } }),
    });
    await openApp(`/chats/${CHAT_ID}`);
    const reads = () => requests.filter((r) => r.path.endsWith('/read')).length;
    const before = reads();

    page = [message({ text: 'два' }), ...page];
    vi.advanceTimersByTime(5000);
    await flushPromises();

    expect(reads()).toBe(before + 1);
  });
});

describe('ответ', () => {
  it('Enter без Ctrl не отправляет', async () => {
    const requests = server();
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const area = wrapper.find('[data-test="reply-text"]');
    await area.setValue('текст');
    await area.trigger('keydown', { key: 'Enter' });
    await area.trigger('keydown', { key: 'Enter', shiftKey: true });
    await flushPromises();

    expect(requests.some((r) => r.method === 'POST' && r.path === messagesPath)).toBe(false);
  });

  it('Ctrl+Enter и кнопка во время отправки: второго запроса нет', async () => {
    server();
    const original = globalThis.fetch;
    let posts = 0;
    let release: () => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if (init.method === 'POST' && path === messagesPath) {
          posts += 1;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return new Response(
            JSON.stringify({ message: message({ direction: 'out', status: 'sending' }) }),
            { status: 201 },
          );
        }
        return original(path, init);
      }),
    );
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const area = wrapper.find('[data-test="reply-text"]');
    await area.setValue('Ответ');
    await area.trigger('keydown', { key: 'Enter', ctrlKey: true });
    await flushPromises();
    // Пользователь жмёт ещё раз: поле и кнопка заблокированы, событий нет.
    // (Прямой вызов submit у формы пользователю недоступен: других полей в форме нет.)
    await area.trigger('keydown', { key: 'Enter', ctrlKey: true });
    await area.trigger('keydown', { key: 'Enter', metaKey: true });
    await wrapper.find('[data-test="reply-send"]').trigger('click');
    await flushPromises();

    expect(posts).toBe(1);
    expect(wrapper.find('[data-test="reply-send"]').text()).toContain('Отправляем');
    release();
    await flushPromises();
  });

  it('поле ответа ограничено 4096 знаками', async () => {
    server();
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="reply-text"]').attributes('maxlength')).toBe('4096');
  });

  it.each([
    [429, 'too_many_requests', 'Подождите'],
    [503, 'bots_disabled', 'выключено'],
    [404, 'not_found', 'Не найдено'],
    [400, 'invalid_request', ''],
  ])(
    'ошибка %i %s: текст у поля, поле снова доступно, текст не потерян',
    async (status, code, part) => {
      server({ [`POST ${messagesPath}`]: () => ({ status, body: { error: code } }) });
      const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

      await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
      await wrapper.find('[data-test="reply-form"]').trigger('submit');
      await flushPromises();

      const error = wrapper.find('[data-test="reply-error"]');
      expect(error.exists()).toBe(true);
      expect(error.text()).toContain(part);
      expect(error.text()).not.toContain(code);
      expect(wrapper.find('[data-test="reply-text"]').attributes('disabled')).toBeUndefined();
      expect(wrapper.find<HTMLTextAreaElement>('[data-test="reply-text"]').element.value).toBe(
        'Ответ',
      );
    },
  );

  it('обрыв сети при отправке: понятный текст', async () => {
    server();
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if (init.method === 'POST' && path === messagesPath) {
          throw new TypeError('Failed to fetch');
        }
        return original(path, init);
      }),
    );
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="reply-error"]').text()).toContain('Нет связи');
  });

  it('после ошибки текст изменили: новый ключ повтора', async () => {
    let calls = 0;
    const requests = server({
      [`POST ${messagesPath}`]: () => {
        calls += 1;
        return calls === 1
          ? { status: 500, body: { error: 'internal_error' } }
          : { status: 201, body: { message: message({ direction: 'out', status: 'sending' }) } };
      },
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();
    await wrapper.find('[data-test="reply-text"]').setValue('Ответ исправленный');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    const keys = requests
      .filter((r) => r.method === 'POST' && r.path === messagesPath)
      .map((r) => (r.body as { clientKey: string }).clientKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('два ответа подряд: у каждого свой ключ', async () => {
    const requests = server({
      [`POST ${messagesPath}`]: () => ({
        status: 201,
        body: { message: message({ direction: 'out', status: 'sending' }) },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    for (const text of ['Ответ', 'Ответ']) {
      await wrapper.find('[data-test="reply-text"]').setValue(text);
      await wrapper.find('[data-test="reply-form"]').trigger('submit');
      await flushPromises();
    }

    const keys = requests
      .filter((r) => r.method === 'POST' && r.path === messagesPath)
      .map((r) => (r.body as { clientKey: string }).clientKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    ['blocked', 'заблокировал бота'],
    ['bot_disconnected', 'бот отключён'],
    ['rate_limited', 'подождать'],
    ['failed', 'Не доставлено'],
  ] as const)('статус ошибки %s виден у сообщения своим текстом', async (code, part) => {
    server({
      [`GET ${messagesPath}`]: () => ({
        body: {
          messages: [message({ direction: 'out', text: 'ответ', status: 'failed', error: code })],
          nextCursor: null,
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const delivery = wrapper.find('[data-test="delivery"]');
    expect(delivery.text()).toContain(part);
    expect(delivery.text()).not.toContain(code === 'failed' ? 'failed' : code);
  });
});

describe('ошибки загрузки страниц', () => {
  it('чат чужой или удалён (404): понятная ошибка, формы ответа нет', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({ status: 404, body: { error: 'not_found' } }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="page-error"]').text()).toContain('Не найдено');
    expect(wrapper.find('[data-test="reply-form"]').exists()).toBe(false);
  });

  it('ответ сервера не той формы: ошибка, сообщений нет', async () => {
    server({
      [`GET ${messagesPath}`]: () => ({ body: { messages: [{ id: 'x' }], nextCursor: null } }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="page-error"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="message"]')).toHaveLength(0);
  });

  it('список: сбой подгрузки следующей страницы не стирает уже показанные чаты', async () => {
    const cursor = `1796711879665000_${CHAT_ID}`;
    server({
      'GET /api/chats': () => ({ body: { chats: [chat()], nextCursor: cursor } }),
      [`GET /api/chats?cursor=${cursor}`]: () => ({
        status: 500,
        body: { error: 'internal_error' },
      }),
    });
    const { wrapper } = await openApp('/chats');

    await wrapper.find('[data-test="load-more"]').trigger('click');
    await flushPromises();

    expect(wrapper.findAll('[data-test="chat-row"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="page-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="load-more"]').exists()).toBe(true);
  });

  it('список: чат, сдвинувшийся между страницами, не задваивается', async () => {
    const cursor = `1796711879665000_${CHAT_ID}`;
    const other = chat({ id: nextId(), visitorName: 'Борис' });
    server({
      'GET /api/chats': () => ({ body: { chats: [chat()], nextCursor: cursor } }),
      [`GET /api/chats?cursor=${cursor}`]: () => ({
        body: { chats: [chat(), other], nextCursor: null },
      }),
    });
    const { wrapper } = await openApp('/chats');

    await wrapper.find('[data-test="load-more"]').trigger('click');
    await flushPromises();

    expect(wrapper.findAll('[data-test="chat-row"]')).toHaveLength(2);
  });

  it('собеседник без имени и ника: «Посетитель»; только ник: @ник', async () => {
    server({
      'GET /api/chats': () => ({
        body: {
          chats: [
            chat({ visitorName: null, visitorUsername: null }),
            chat({ id: nextId(), visitorName: null, visitorUsername: 'nick_only' }),
          ],
          nextCursor: null,
        },
      }),
    });
    const { wrapper } = await openApp('/chats');

    const rows = wrapper.findAll('[data-test="chat-row"]').map((row) => row.text());
    expect(rows[0]).toContain('Посетитель');
    expect(rows[1]).toContain('@nick_only');
  });
});
