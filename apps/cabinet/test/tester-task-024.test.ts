import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import type { ClientBot } from '@saas/shared';
import { forgetSession } from '../src/session.ts';
import { ACCOUNT_A, fakeServer, meWith, type FakeHandler } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-024, tester: страница «Боты». Токен после отправки нигде не остаётся (поле, DOM,
// ответ сервера), ошибки сервера и сети показываются нашим текстом, без кода и токена.

const BOT_ID = '66666666-6666-4666-8666-666666666666';
const TOKEN = '987654321:QQSecretPartOfTokenForTester024xyz';
const SECRET_PART = 'QQSecretPartOfTokenForTester024xyz';

function bot(change: Partial<ClientBot> = {}): ClientBot {
  return {
    id: BOT_ID,
    platform: 'telegram',
    username: 'Shop_bot',
    status: 'active',
    welcomeText: 'Здравствуйте!',
    siteIds: [],
    createdAt: '2026-12-01T10:00:00.000Z',
    ...change,
  };
}

function botsServer(bots: ClientBot[], extra: Record<string, FakeHandler> = {}) {
  return fakeServer({
    'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
    'GET /api/bots': () => ({ body: { bots, enabled: true } }),
    'GET /api/sites': () => ({ body: { sites: [] } }),
    ...extra,
  });
}

function expectTokenNowhere(html: string) {
  expect(html).not.toContain(SECRET_PART);
  expect(document.body.textContent).not.toContain(SECRET_PART);
  for (const element of document.body.querySelectorAll('*')) {
    for (const attribute of element.getAttributeNames()) {
      expect(element.getAttribute(attribute) ?? '').not.toContain(SECRET_PART);
    }
  }
}

async function submitToken(wrapper: Awaited<ReturnType<typeof openApp>>['wrapper']) {
  await wrapper.find('[data-test="bot-token"]').setValue(TOKEN);
  await wrapper.find('[data-test="connect-bot"]').trigger('submit');
  await flushPromises();
}

beforeAll(async () => {
  await import('../src/pages/BotsPage.vue');
}, 60_000);

beforeEach(() => {
  forgetSession();
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('токен после отправки', () => {
  it('успех: поле пустое, токена нет ни в DOM, ни в атрибутах', async () => {
    botsServer([], { 'POST /api/bots': () => ({ status: 201, body: { bot: bot() } }) });
    const { wrapper } = await openApp('/bots');

    await submitToken(wrapper);

    const input = wrapper.find<HTMLInputElement>('[data-test="bot-token"]');
    expect(input.element.value).toBe('');
    expect(input.attributes('value') ?? '').toBe('');
    expectTokenNowhere(wrapper.html());
  });

  it('сервер по ошибке вернул токен в записи бота: на страницу он не попадает', async () => {
    botsServer([], {
      'POST /api/bots': () => ({
        status: 201,
        body: { bot: { ...bot(), token: TOKEN, tokenEncrypted: TOKEN } },
      }),
    });
    const { wrapper } = await openApp('/bots');

    await submitToken(wrapper);

    expect(wrapper.findAll('[data-test="bot-row"]')).toHaveLength(1);
    expectTokenNowhere(wrapper.html());
  });

  it('список с лишним полем token: на страницу токен не попадает', async () => {
    fakeServer({
      'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
      'GET /api/bots': () => ({
        body: { bots: [{ ...bot(), token: TOKEN }], enabled: true },
      }),
      'GET /api/sites': () => ({ body: { sites: [] } }),
    });
    const { wrapper } = await openApp('/bots');

    expect(wrapper.findAll('[data-test="bot-row"]')).toHaveLength(1);
    expectTokenNowhere(wrapper.html());
  });

  it('ошибка сервера: токен не выводится в тексте ошибки и в разметке', async () => {
    botsServer([], {
      'POST /api/bots': () => ({ status: 400, body: { error: 'invalid_bot_token' } }),
    });
    const { wrapper } = await openApp('/bots');

    await submitToken(wrapper);

    expect(wrapper.find('[data-test="connect-error"]').text()).toContain('Telegram не принял');
    expectTokenNowhere(wrapper.html());
  });

  it('кнопка заблокирована, пока идёт запрос: второй отправки нет', async () => {
    let release: (() => void) | undefined;
    const posts: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        if (method === 'POST' && path === '/api/bots') {
          posts.push(init.body);
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return new Response(JSON.stringify({ bot: bot() }), { status: 201 });
        }
        const bodies: Record<string, unknown> = {
          '/api/me': meWith(ACCOUNT_A),
          '/api/bots': { bots: [], enabled: true },
          '/api/sites': { sites: [] },
        };
        return new Response(JSON.stringify(bodies[path] ?? { error: 'not_found' }), {
          status: path in bodies ? 200 : 404,
        });
      }),
    );
    const { wrapper } = await openApp('/bots');

    await wrapper.find('[data-test="bot-token"]').setValue(TOKEN);
    await wrapper.find('[data-test="connect-bot"]').trigger('submit');
    await flushPromises();
    const button = wrapper.find<HTMLButtonElement>(
      '[data-test="connect-bot"] button[type="submit"]',
    );
    expect(button.element.disabled).toBe(true);
    await button.trigger('click');
    await flushPromises();

    release?.();
    await flushPromises();

    expect(posts).toHaveLength(1);
    expect(button.element.disabled).toBe(false);
    expect(wrapper.find<HTMLInputElement>('[data-test="bot-token"]').element.value).toBe('');
  });
});

describe('ошибки подключения: наш текст', () => {
  it.each([
    ['messenger_rejected', 400, 'Telegram отклонил запрос'],
    ['too_many_requests', 429, 'Слишком много попыток'],
    ['forbidden', 403, 'Нет доступа'],
    ['validation_error', 400, 'Проверьте введённые данные'],
    ['internal_error', 500, 'На сервере произошла ошибка'],
  ])('%s (%i): «%s»', async (code, status, text) => {
    botsServer([], { 'POST /api/bots': () => ({ status, body: { error: code } }) });
    const { wrapper } = await openApp('/bots');

    await submitToken(wrapper);

    const shown = wrapper.find('[data-test="connect-error"]').text();
    expect(shown).toContain(text);
    expect(shown).not.toContain(code);
  });

  it('неизвестный код, похожий на токен: общий текст, кода и токена на экране нет', async () => {
    botsServer([], { 'POST /api/bots': () => ({ status: 400, body: { error: TOKEN } }) });
    const { wrapper } = await openApp('/bots');

    await submitToken(wrapper);

    expect(wrapper.find('[data-test="connect-error"]').text()).toContain('Что-то пошло не так');
    expectTokenNowhere(wrapper.html());
  });

  it('сеть недоступна: текст про связь', async () => {
    fakeServer({
      'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
      'GET /api/bots': () => ({ body: { bots: [], enabled: true } }),
      'GET /api/sites': () => ({ body: { sites: [] } }),
    });
    const { wrapper } = await openApp('/bots');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError(`Failed to fetch ${TOKEN}`);
      }),
    );

    await submitToken(wrapper);

    expect(wrapper.find('[data-test="connect-error"]').text()).toContain('Нет связи с сервером');
    expectTokenNowhere(wrapper.html());
  });

  it('ответ не той формы после подключения: ошибка, бота в списке нет', async () => {
    botsServer([], {
      'POST /api/bots': () => ({ status: 201, body: { bot: { ...bot(), status: 'weird' } } }),
    });
    const { wrapper } = await openApp('/bots');

    await submitToken(wrapper);

    expect(wrapper.find('[data-test="connect-error"]').text()).toContain('непонятный ответ');
    expect(wrapper.findAll('[data-test="bot-row"]')).toHaveLength(0);
  });

  it('после ошибки следующая успешная попытка убирает текст ошибки', async () => {
    let fail = true;
    botsServer([], {
      'POST /api/bots': () =>
        fail
          ? { status: 502, body: { error: 'messenger_unavailable' } }
          : { status: 201, body: { bot: bot() } },
    });
    const { wrapper } = await openApp('/bots');

    await submitToken(wrapper);
    expect(wrapper.find('[data-test="connect-error"]').exists()).toBe(true);
    fail = false;
    await submitToken(wrapper);

    expect(wrapper.find('[data-test="connect-error"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="bot-row"]')).toHaveLength(1);
  });
});

describe('ошибки в карточке бота', () => {
  it.each([
    [
      `POST /api/bots/${BOT_ID}/disconnect`,
      'disconnect-bot',
      502,
      'messenger_unavailable',
      'Telegram не отвечает',
    ],
    [`POST /api/bots/${BOT_ID}/disconnect`, 'disconnect-bot', 403, 'forbidden', 'Нет доступа'],
    [`DELETE /api/bots/${BOT_ID}`, 'delete-bot', 404, 'not_found', 'Не найдено'],
    [`DELETE /api/bots/${BOT_ID}`, 'delete-bot', 400, 'messenger_rejected', 'Telegram отклонил'],
    [`PUT /api/bots/${BOT_ID}/sites`, 'save-sites', 403, 'forbidden', 'Нет доступа'],
    [`PUT /api/bots/${BOT_ID}`, 'save-welcome', 503, 'bots_disabled', 'выключено'],
  ])('%s → %i %s: текст в карточке, бот не меняется', async (route, button, status, code, text) => {
    botsServer([bot()], { [route]: () => ({ status, body: { error: code } }) });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    const { wrapper } = await openApp('/bots');

    await wrapper.find(`[data-test="${button}"]`).trigger('click');
    await flushPromises();

    const error = wrapper.find('[data-test="bot-error"]').text();
    expect(error).toContain(text);
    expect(error).not.toContain(code);
    const rows = wrapper.findAll('[data-test="bot-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text()).toContain('Подключён');
  });

  it('приветствие с разметкой показывается текстом, не HTML', async () => {
    botsServer([bot({ welcomeText: '<img src=x onerror="window.__xss24=1">' })]);
    const { wrapper } = await openApp('/bots');

    const welcome = wrapper.find<HTMLTextAreaElement>('[data-test="welcome-text"]');
    expect(welcome.element.value).toBe('<img src=x onerror="window.__xss24=1">');
    expect(document.querySelectorAll('img').length).toBe(0);
  });
});
