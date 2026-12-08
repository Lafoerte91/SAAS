import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import type { ChatMessage, ChatSummary, ChatVisit } from '@saas/shared';
import chatsPageSource from '../src/pages/ChatsPage.vue?raw';
import chatPageSource from '../src/pages/ChatPage.vue?raw';
import chatVisitsSource from '../src/components/ChatVisits.vue?raw';
import { forgetSession } from '../src/session.ts';
import { ACCOUNT_A, fakeServer, meWith, type FakeHandler } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-025: страницы «Чаты» и чат: список, история, «Откуда пришёл», ответ, опрос.

const CHAT_ID = '77777777-7777-4777-8777-777777777777';
const VISIT_ID = '88888888-8888-4888-8888-888888888888';
const CURSOR = `1796711879665000_${CHAT_ID}`;
const XSS = '<img src=x onerror=alert(1)><script>alert(2)</script>';

let idCounter = 0;
function nextId(): string {
  idCounter += 1;
  return `99999999-9999-4999-8999-${String(idCounter).padStart(12, '0')}`;
}

// Каждое следующее сообщение на секунду позже: как на сервере, где время растёт.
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
    createdAt: new Date(Date.UTC(2026, 11, 8, 10, 0, idCounter)).toISOString(),
    ...change,
  };
}

function visit(change: Partial<ChatVisit> = {}): ChatVisit {
  return {
    id: VISIT_ID,
    siteDomain: 'site.ru',
    landingUrl: 'https://site.ru/',
    pageUrl: 'https://site.ru/price?a=1',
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
    // Настоящий сервер отвечает 204; Response заглушки с телом 204 не создаётся, поэтому 200.
    [`POST /api/chats/${CHAT_ID}/read`]: () => ({ status: 200 }),
    ...extra,
  });
}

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

describe('страница «Чаты»', () => {
  it('ссылка «Чаты» в шапке ведёт на список', async () => {
    server();
    const { wrapper, router } = await openApp('/');

    await wrapper.find('[data-test="nav-chats"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('chats');
    expect(wrapper.find('h1').text()).toBe('Чаты');
  });

  it('строка чата: мессенджер, собеседник, последнее сообщение, время, сайт и источник', async () => {
    server();
    const { wrapper } = await openApp('/chats');

    const row = wrapper.find('[data-test="chat-row"]');
    expect(row.text()).toContain('Telegram');
    expect(row.text()).toContain('Анна');
    expect(row.text()).toContain('Сколько стоит доставка?');
    expect(row.text()).toContain('08.12.2026');
    expect(row.text()).toContain('site.ru');
    expect(row.text()).toContain('yandex');
    expect(row.find('[data-test="chat-unread"]').exists()).toBe(true);
    expect(row.find('a').attributes('href')).toBe(`/chats/${CHAT_ID}`);
  });

  it('чат без визита: «без источника»', async () => {
    server({
      'GET /api/chats': () => ({ body: { chats: [chat({ lastVisit: null })], nextCursor: null } }),
    });
    const { wrapper } = await openApp('/chats');

    expect(wrapper.find('[data-test="chat-row"]').text()).toContain('без источника');
  });

  it('подгрузка следующей страницы по курсору', async () => {
    const second = chat({ id: nextId(), visitorName: 'Борис' });
    const requests = server({
      'GET /api/chats': () => ({ body: { chats: [chat()], nextCursor: CURSOR } }),
      [`GET /api/chats?cursor=${CURSOR}`]: () => ({ body: { chats: [second], nextCursor: null } }),
    });
    const { wrapper } = await openApp('/chats');

    await wrapper.find('[data-test="load-more"]').trigger('click');
    await flushPromises();

    expect(requests.some((request) => request.path === `/api/chats?cursor=${CURSOR}`)).toBe(true);
    expect(wrapper.findAll('[data-test="chat-row"]')).toHaveLength(2);
    expect(wrapper.find('[data-test="load-more"]').exists()).toBe(false);
  });

  it('пусто: подсказка подключить бота и поставить виджет', async () => {
    server({ 'GET /api/chats': () => ({ body: { chats: [], nextCursor: null } }) });
    const { wrapper } = await openApp('/chats');

    const empty = wrapper.find('[data-test="chats-empty"]');
    expect(empty.text()).toContain('бот');
    expect(empty.text()).toContain('виджет');
    const links = empty.findAll('a').map((link) => link.attributes('href'));
    expect(links).toEqual(expect.arrayContaining(['/bots', '/sites']));
  });

  it('имя, текст и источник с разметкой выводятся текстом', async () => {
    server({
      'GET /api/chats': () => ({
        body: {
          chats: [
            chat({
              visitorName: XSS,
              lastMessage: message({ text: XSS }),
              lastVisit: visit({ utmSource: XSS }),
            }),
          ],
          nextCursor: null,
        },
      }),
    });
    const { wrapper } = await openApp('/chats');

    expect(wrapper.text()).toContain(XSS);
    expect(document.querySelectorAll('main img, main script').length).toBe(0);
  });
});

describe('страница чата', () => {
  it('история на экране от старых к новым, статусы исходящих, вложения и /start', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}/messages`]: () => ({
        body: {
          // Сервер отдаёт от новых к старым.
          messages: [
            message({ type: 'start', text: null, visitId: VISIT_ID }),
            message({ type: 'photo', text: 'подпись' }),
            message({ type: 'document', text: null, fileName: 'прайс.pdf' }),
            message({ type: 'voice', text: null }),
            message({ direction: 'out', text: 'ответ', status: 'sent' }),
            message({ direction: 'out', text: 'не дошло', status: 'failed', error: 'blocked' }),
          ].reverse(),
          nextCursor: null,
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const lines = wrapper.findAll('[data-test="message"]').map((line) => line.text());
    expect(lines[0]).toContain('Посетитель начал чат');
    expect(lines[0]).toContain('site.ru');
    expect(lines[1]).toContain('[фото] подпись');
    expect(lines[2]).toContain('[файл: прайс.pdf]');
    expect(lines[3]).toContain('[голосовое]');
    expect(lines[4]).toContain('Отправлено');
    expect(lines[5]).toContain('заблокировал бота');
  });

  it('при открытии чат отмечается просмотренным', async () => {
    const requests = server();
    await openApp(`/chats/${CHAT_ID}`);

    expect(
      requests.some((r) => r.method === 'POST' && r.path === `/api/chats/${CHAT_ID}/read`),
    ).toBe(true);
  });

  it('«Откуда пришёл»: все поля визита; адрес http(s) ссылкой в новой вкладке без referrer', async () => {
    server();
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const block = wrapper.find('[data-test="visit"]');
    for (const value of [
      'site.ru',
      'https://site.ru/',
      'https://site.ru/price?a=1',
      'https://ya.ru/search',
      'yandex',
      'cpc',
      'зима',
      'баннер',
      'доставка',
      '777',
      '1700000000123456789',
      '08.12.2026',
    ]) {
      expect(block.text()).toContain(value);
    }
    const link = block.find('a[href="https://site.ru/price?a=1"]');
    expect(link.exists()).toBe(true);
    expect(link.attributes('target')).toBe('_blank');
    expect(link.attributes('rel')).toBe('noopener noreferrer');
  });

  // TASK-027 (security TASK-025, п. 4): текст ссылки и href из одного разобранного адреса.
  // Кириллический домен виден читаемым, а href ведёт на тот же адрес (punycode).
  it('ссылка: текст и href это один адрес; кириллический домен читаемый', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: {
          chat: chat(),
          botActive: true,
          visits: [
            visit({
              landingUrl: 'https://Пример.РФ/каталог?q=1',
              pageUrl: 'HTTPS://SITE.ru:443/a/../b',
              referrer: 'https://xn--e1afmkfd.xn--p1ai/',
            }),
          ],
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const links = wrapper.findAll('[data-test="visit"] a');
    const pairs = links.map((link) => [link.text(), link.attributes('href')]);
    expect(pairs).toEqual([
      [
        'https://пример.рф/%D0%BA%D0%B0%D1%82%D0%B0%D0%BB%D0%BE%D0%B3?q=1',
        'https://xn--e1afmkfd.xn--p1ai/%D0%BA%D0%B0%D1%82%D0%B0%D0%BB%D0%BE%D0%B3?q=1',
      ],
      ['https://site.ru/b', 'https://site.ru/b'],
      ['https://пример.рф/', 'https://xn--e1afmkfd.xn--p1ai/'],
    ]);
    for (const [text, href] of pairs) {
      expect(new URL(text ?? '').href).toBe(href);
    }
  });

  it('адрес javascript: и разметка в адресах и метках: только текст, не ссылка', async () => {
    const evil = 'javascript:alert(1)';
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: {
          chat: chat(),
          botActive: true,
          visits: [
            visit({
              pageUrl: evil,
              referrer: `https://x.ru/"><script>alert(1)</script>`,
              utmCampaign: XSS,
            }),
          ],
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const block = wrapper.find('[data-test="visit"]');
    expect(block.text()).toContain(evil);
    expect(block.text()).toContain(XSS);
    const hrefs = block.findAll('a').map((link) => link.attributes('href') ?? '');
    expect(hrefs.some((href) => href.startsWith('javascript:'))).toBe(false);
    expect(document.querySelectorAll('main img, main script').length).toBe(0);
  });

  it('чат без визитов: «без источника»', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: { chat: chat({ lastVisit: null }), botActive: true, visits: [] },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="no-source"]').exists()).toBe(true);
  });

  it('текст сообщения с разметкой выводится текстом', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}/messages`]: () => ({
        body: { messages: [message({ text: XSS })], nextCursor: null },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="message"]').text()).toContain(XSS);
    expect(document.querySelectorAll('main img, main script').length).toBe(0);
  });

  it('старые сообщения подгружаются по курсору и встают выше', async () => {
    const older = message({ text: 'самое старое' });
    const requests = server({
      [`GET /api/chats/${CHAT_ID}/messages`]: () => ({
        body: { messages: [message({ text: 'новое' })], nextCursor: CURSOR },
      }),
      [`GET /api/chats/${CHAT_ID}/messages?cursor=${CURSOR}`]: () => ({
        body: { messages: [older], nextCursor: null },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="load-older"]').trigger('click');
    await flushPromises();

    expect(requests.some((r) => r.path.endsWith(`?cursor=${CURSOR}`))).toBe(true);
    const lines = wrapper.findAll('[data-test="message"]').map((line) => line.text());
    expect(lines[0]).toContain('самое старое');
    expect(lines[1]).toContain('новое');
  });
});

describe('ответ из чата', () => {
  it('кнопка: текст и ключ повтора уходят на сервер, сообщение в истории, поле очищено', async () => {
    const requests = server({
      [`POST /api/chats/${CHAT_ID}/messages`]: () => ({
        status: 201,
        body: { message: message({ direction: 'out', text: 'Ответ', status: 'sending' }) },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    const post = requests.find((r) => r.method === 'POST' && r.path.endsWith('/messages'));
    const body = post?.body as { text: string; clientKey: string };
    expect(body.text).toBe('Ответ');
    expect(body.clientKey).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(wrapper.find<HTMLTextAreaElement>('[data-test="reply-text"]').element.value).toBe('');
    const last = wrapper.findAll('[data-test="message"]').at(-1);
    expect(last?.text()).toContain('Ответ');
    expect(last?.text()).toContain('Отправляется');
  });

  it('Ctrl+Enter отправляет', async () => {
    const requests = server({
      [`POST /api/chats/${CHAT_ID}/messages`]: () => ({
        status: 201,
        body: { message: message({ direction: 'out', status: 'sending' }) },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const area = wrapper.find('[data-test="reply-text"]');
    await area.setValue('Быстрый ответ');
    await area.trigger('keydown', { key: 'Enter', ctrlKey: true });
    await flushPromises();

    expect(requests.some((r) => r.method === 'POST' && r.path.endsWith('/messages'))).toBe(true);
  });

  it('на время отправки поле и кнопка заблокированы', async () => {
    let release: () => void = () => undefined;
    server();
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        if (init.method === 'POST' && path.endsWith('/messages')) {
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

    await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-test="reply-text"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="reply-send"]').attributes('disabled')).toBeDefined();

    release();
    await flushPromises();
    expect(wrapper.find('[data-test="reply-send"]').attributes('disabled')).toBeUndefined();
  });

  it('ошибка сервера своим текстом; повтор того же текста с тем же ключом', async () => {
    let calls = 0;
    const requests = server({
      [`POST /api/chats/${CHAT_ID}/messages`]: () => {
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
    expect(wrapper.find('[data-test="reply-error"]').text()).toContain('ошибка');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    const keys = requests
      .filter((r) => r.method === 'POST' && r.path.endsWith('/messages'))
      .map((r) => (r.body as { clientKey: string }).clientKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('бот отключён: 409 с понятным текстом', async () => {
    server({
      [`POST /api/chats/${CHAT_ID}/messages`]: () => ({
        status: 409,
        body: { error: 'bot_disconnected' },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="reply-error"]').text()).toContain('Бот отключён');
  });

  // TASK-027: общий предел запросов кабинета. 429 показывается своим текстом, вход не нужен.
  it('ответ 429: свой текст, страница чата остаётся, на вход не уводит', async () => {
    server({
      [`POST /api/chats/${CHAT_ID}/messages`]: () => ({
        status: 429,
        body: { error: 'too_many_requests' },
      }),
    });
    const { wrapper, router } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="reply-error"]').text()).toContain('Подождите');
    expect(router.currentRoute.value.path).toBe(`/chats/${CHAT_ID}`);
  });

  it('чат не загрузился из-за 429: свой текст, на вход не уводит', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({ status: 429, body: { error: 'too_many_requests' } }),
    });
    const { wrapper, router } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="page-error"]').text()).toContain('Подождите');
    expect(router.currentRoute.value.path).toBe(`/chats/${CHAT_ID}`);
  });

  it('пустой текст не отправляется', async () => {
    const requests = server();
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-text"]').setValue('   ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    expect(requests.some((r) => r.method === 'POST' && r.path.endsWith('/messages'))).toBe(false);
    expect(wrapper.find('[data-test="reply-error"]').exists()).toBe(true);
  });

  it('бот отключён (botActive false): предупреждение, поля ответа нет', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: { chat: chat(), botActive: false, visits: [] },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="bot-inactive"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="reply-form"]').exists()).toBe(false);
  });
});

describe('опрос новых сообщений', () => {
  it('раз в 5 секунд, пока вкладка видна: новые сообщения и статусы появляются', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const first = message({ text: 'вопрос' });
    let reply: ChatMessage[] = [first];
    const requests = server({
      [`GET /api/chats/${CHAT_ID}/messages`]: () => ({
        body: { messages: reply, nextCursor: null },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);
    const before = requests.length;

    reply = [message({ text: 'ещё вопрос' }), first];
    vi.advanceTimersByTime(5000);
    await flushPromises();

    expect(requests.length).toBeGreaterThan(before);
    expect(wrapper.findAll('[data-test="message"]').map((line) => line.text())).toEqual([
      expect.stringContaining('вопрос'),
      expect.stringContaining('ещё вопрос'),
    ]);
  });

  it('вкладка скрыта: запросов нет', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const requests = server();
    await openApp(`/chats/${CHAT_ID}`);
    const before = requests.length;
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

    vi.advanceTimersByTime(15_000);
    await flushPromises();

    expect(requests.length).toBe(before);
  });

  it('после ухода со страницы опрос остановлен', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const requests = server();
    const { router } = await openApp(`/chats/${CHAT_ID}`);
    await router.push('/chats');
    await flushPromises();
    const before = requests.length;

    vi.advanceTimersByTime(15_000);
    await flushPromises();

    expect(requests.length).toBe(before);
  });
});

describe('вёрстка для телефона (360 px)', () => {
  it('длинные строки переносятся, фиксированной ширины больше 360 px нет', () => {
    for (const source of [chatsPageSource, chatPageSource, chatVisitsSource]) {
      expect(source).toContain('overflow-wrap: anywhere');
      expect(source).not.toMatch(/(?<!max-)width:\s*(3[6-9]\d|[4-9]\d\d|\d{4,})px/);
      expect(source).not.toContain('v-html');
    }
  });
});
