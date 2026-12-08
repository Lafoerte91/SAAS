import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import type { ChatMessage, ChatSummary, ChatVisit } from '@saas/shared';
import { readableUrl } from '../src/chat-format.ts';
import { forgetSession } from '../src/session.ts';
import { ACCOUNT_A, fakeServer, meWith, type FakeHandler } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// tester TASK-027: 429 общего предела кабинета на страницах чатов и опрос после окна;
// readableUrl на трудных адресах (текст и href это один адрес, исключений нет).

const CHAT_ID = '77777777-7777-4777-8777-777777777777';
const VISIT_ID = '88888888-8888-4888-8888-888888888888';
const CURSOR = `1796711879665000_${CHAT_ID}`;
const TOO_MANY = 'Слишком много попыток. Подождите немного и попробуйте снова.';

let idCounter = 0;
function message(change: Partial<ChatMessage> = {}): ChatMessage {
  idCounter += 1;
  return {
    id: `99999999-9999-4999-8999-${String(idCounter).padStart(12, '0')}`,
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
    pageUrl: 'https://site.ru/price',
    referrer: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    yclid: null,
    clientId: null,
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
    visitorUsername: null,
    lastMessage: message(),
    lastMessageAt: '2026-12-08T10:00:00.000Z',
    hasUnread: false,
    lastVisit: null,
    ...change,
  };
}

const tooMany = () => ({ status: 429, body: { error: 'too_many_requests' } });

function server(extra: Record<string, FakeHandler> = {}) {
  return fakeServer({
    'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
    'GET /api/chats': () => ({ body: { chats: [chat()], nextCursor: null } }),
    [`GET /api/chats/${CHAT_ID}`]: () => ({
      body: { chat: chat(), botActive: true, visits: [visit()] },
    }),
    [`GET /api/chats/${CHAT_ID}/messages`]: () => ({
      body: { messages: [message({ text: 'вопрос' })], nextCursor: null },
    }),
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

describe('429 общего предела на страницах чатов', () => {
  it('список чатов: 429 своим текстом, остаётся на странице, на вход не уводит', async () => {
    server({ 'GET /api/chats': tooMany });
    const { wrapper, router } = await openApp('/chats');

    expect(wrapper.find('[data-test="page-error"]').text()).toBe(TOO_MANY);
    expect(router.currentRoute.value.path).toBe('/chats');
    expect(router.currentRoute.value.name).not.toBe('login');
    // Пустой список не показывается как «чатов нет».
    expect(wrapper.find('[data-test="chats-empty"]').exists()).toBe(false);
  });

  it('список чатов: «показать ещё» получил 429 — свой текст, уже показанные чаты на месте', async () => {
    server({
      'GET /api/chats': () => ({ body: { chats: [chat()], nextCursor: CURSOR } }),
      [`GET /api/chats?cursor=${CURSOR}`]: tooMany,
    });
    const { wrapper, router } = await openApp('/chats');

    await wrapper.find('[data-test="load-more"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="page-error"]').text()).toBe(TOO_MANY);
    expect(wrapper.findAll('[data-test="chat-row"]')).toHaveLength(1);
    expect(router.currentRoute.value.path).toBe('/chats');
  });

  it('чат: история не загрузилась из-за 429 — свой текст, на вход не уводит', async () => {
    server({ [`GET /api/chats/${CHAT_ID}/messages`]: tooMany });
    const { wrapper, router } = await openApp(`/chats/${CHAT_ID}`);

    expect(wrapper.find('[data-test="page-error"]').text()).toBe(TOO_MANY);
    expect(router.currentRoute.value.path).toBe(`/chats/${CHAT_ID}`);
  });

  it('чат: опрос получил 429 — ошибка не показывается, после окна опрос снова приносит сообщения', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const first = message({ text: 'вопрос' });
    let limited = false;
    let page: ChatMessage[] = [first];
    const requests = server({
      [`GET /api/chats/${CHAT_ID}/messages`]: () =>
        limited ? tooMany() : { body: { messages: page, nextCursor: null } },
    });
    const { wrapper, router } = await openApp(`/chats/${CHAT_ID}`);
    const pollsOf = () =>
      requests.filter((r) => r.method === 'GET' && r.path === `/api/chats/${CHAT_ID}/messages`)
        .length;

    // Окно предела: два опроса подряд получают 429.
    limited = true;
    const beforeLimited = pollsOf();
    for (let i = 0; i < 2; i += 1) {
      vi.advanceTimersByTime(5000);
      await flushPromises();
    }
    expect(pollsOf()).toBe(beforeLimited + 2);
    expect(wrapper.find('[data-test="page-error"]').exists()).toBe(false);
    expect(router.currentRoute.value.path).toBe(`/chats/${CHAT_ID}`);

    // Окно прошло: следующий опрос приносит новое сообщение.
    limited = false;
    page = [message({ text: 'после окна' }), first];
    vi.advanceTimersByTime(5000);
    await flushPromises();

    const lines = wrapper.findAll('[data-test="message"]').map((line) => line.text());
    expect(lines).toEqual([
      expect.stringContaining('вопрос'),
      expect.stringContaining('после окна'),
    ]);
    expect(router.currentRoute.value.path).toBe(`/chats/${CHAT_ID}`);
  });

  it('чат: ответ получил 429, затем окно прошло — повтор того же текста с тем же ключом уходит', async () => {
    let calls = 0;
    const requests = server({
      [`POST /api/chats/${CHAT_ID}/messages`]: () => {
        calls += 1;
        return calls === 1
          ? tooMany()
          : { status: 201, body: { message: message({ direction: 'out', status: 'sending' }) } };
      },
    });
    const { wrapper, router } = await openApp(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-text"]').setValue('Ответ');
    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-test="reply-error"]').text()).toContain('Подождите');
    expect(router.currentRoute.value.path).toBe(`/chats/${CHAT_ID}`);

    await wrapper.find('[data-test="reply-form"]').trigger('submit');
    await flushPromises();

    const keys = requests
      .filter((r) => r.method === 'POST' && r.path.endsWith('/messages'))
      .map((r) => (r.body as { clientKey: string }).clientKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(wrapper.find('[data-test="reply-error"]').exists()).toBe(false);
  });
});

describe('readableUrl: трудные адреса', () => {
  // Текст из одного разобранного URL: по тексту браузер придёт туда же, куда ведёт href.
  function expectSameAddress(value: string): string {
    const url = new URL(value);
    let text = '';
    expect(() => {
      text = readableUrl(url);
    }).not.toThrow();
    expect(new URL(text).href).toBe(url.href);
    return text;
  }

  it.each([
    ['кириллица', 'https://пример.рф/', 'https://пример.рф/'],
    ['кириллица из punycode', 'https://xn--e1afmkfd.xn--p1ai/', 'https://пример.рф/'],
    ['смешанные метки', 'https://shop.пример.рф/', 'https://shop.пример.рф/'],
    ['латиница и кириллица в одной метке', 'https://abc-пример.рф/', 'https://abc-пример.рф/'],
    ['порт', 'https://пример.рф:8443/', 'https://пример.рф:8443/'],
    ['порт по умолчанию убирается', 'https://пример.рф:443/', 'https://пример.рф/'],
    [
      'путь с %-кодами',
      'https://пример.рф/%D0%BA%D0%B0%D1%82?q=%20x#%41',
      'https://пример.рф/%D0%BA%D0%B0%D1%82?q=%20x#%41',
    ],
    ['верхний регистр', 'HTTPS://ПРИМЕР.РФ/A', 'https://пример.рф/A'],
  ])('%s: %s → %s', (_name, value, text) => {
    expect(expectSameAddress(value)).toBe(text);
  });

  it('очень длинный настоящий хост (4 метки по 63 символа): без исключения, тот же адрес', () => {
    const label = 'a'.repeat(63);
    const text = expectSameAddress(`https://${label}.${label}.${label}.${label.slice(0, 57)}.ru/`);
    expect(text.length).toBeGreaterThan(250);
  });

  it('длинная кириллическая метка: без исключения, тот же адрес', () => {
    // 20 кириллических букв в punycode укладываются в 63 символа метки.
    expectSameAddress(`https://${'я'.repeat(20)}.рф/`);
  });

  it.each([
    ['неверный punycode', 'xn--zzzzzzzz'],
    ['пустой код после xn--', 'xn--'],
    ['только дефис', 'xn---'],
    ['очень длинное имя (10 000 символов)', 'xn--' + 'a1'.repeat(5000)],
    ['кодовая точка суррогата', 'xn--x1y'],
  ])('%s: без исключения, остаётся исходное имя', (_name, label) => {
    const url = new URL('https://site.ru/a?b=1');
    Object.defineProperty(url, 'hostname', { value: `${label}.ru` });

    let text = '';
    expect(() => {
      text = readableUrl(url);
    }).not.toThrow();
    expect(text.startsWith('https://')).toBe(true);
    expect(text.endsWith('/a?b=1')).toBe(true);
  });
});

describe('«Откуда пришёл»: текст ссылки и href', () => {
  it('порт, путь с %-кодами и смешанные метки: текст ведёт туда же, куда href', async () => {
    server({
      [`GET /api/chats/${CHAT_ID}`]: () => ({
        body: {
          chat: chat(),
          botActive: true,
          visits: [
            visit({
              landingUrl: 'https://shop.пример.рф:8443/%D0%B0?x=%20',
              pageUrl: 'https://abc-пример.рф/путь',
              referrer: 'http://' + 'b'.repeat(63) + '.ru/',
            }),
          ],
        },
      }),
    });
    const { wrapper } = await openApp(`/chats/${CHAT_ID}`);

    const links = wrapper.findAll('[data-test="visit"] a');
    expect(links).toHaveLength(3);
    for (const link of links) {
      const href = link.attributes('href') ?? '';
      expect(new URL(link.text()).href).toBe(href);
    }
    expect(links[0]?.text()).toBe('https://shop.пример.рф:8443/%D0%B0?x=%20');
  });
});
