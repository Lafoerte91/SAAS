import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import type { ClientBot, Site } from '@saas/shared';
import { forgetSession } from '../src/session.ts';
import { ACCOUNT_A, fakeServer, meWith, type FakeHandler } from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-024: страница «Боты»: инструкция BotFather, подключение по токену, список ботов
// со статусом, привязка к сайтам, приветствие, отключение и удаление.

const BOT_ID = '66666666-6666-4666-8666-666666666666';
const SITE_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_SITE_ID = '55555555-5555-4555-8555-555555555555';
// Не пример из инструкции: проверяется, что именно введённый токен не попал на страницу.
const TOKEN = '987654321:ZZHdqTcvCH1vGWJxfSeofSAs0K5PALDsXY';
const XSS = '<img src=x onerror=alert(1)>';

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

function site(id: string, domain: string): Site {
  return {
    id,
    domain,
    siteKey: 'AbCdEfGhIjKlMnOpQrStUv12',
    metrikaCounterId: null,
    installation: { status: 'not_found', lastSeenAt: null },
    createdAt: '2026-12-01T10:00:00.000Z',
  };
}

const sites = [site(SITE_ID, 'site.ru'), site(OTHER_SITE_ID, 'other.ru')];

function botsServer(bots: ClientBot[], extra: Record<string, FakeHandler> = {}, enabled = true) {
  return fakeServer({
    'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
    'GET /api/bots': () => ({ body: { bots, enabled } }),
    'GET /api/sites': () => ({ body: { sites } }),
    ...extra,
  });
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

describe('страница «Боты»', () => {
  it('ссылка в шапке и инструкция BotFather', async () => {
    botsServer([]);
    const { wrapper, router } = await openApp('/');

    await wrapper.find('[data-test="nav-bots"]').trigger('click');
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('bots');
    expect(wrapper.find('h1').text()).toBe('Боты');
    const help = wrapper.find('[data-test="botfather-help"]').text();
    expect(help).toContain('@BotFather');
    expect(help).toContain('/newbot');
    expect(help).toContain('bot');
    expect(help).toContain('/token');
  });

  it('поле токена скрыто и без автозаполнения', async () => {
    botsServer([]);
    const { wrapper } = await openApp('/bots');

    const input = wrapper.find('[data-test="bot-token"]');
    expect(input.attributes('type')).toBe('password');
    expect(input.attributes('autocomplete')).toBe('off');
  });

  it('подключение: токен уходит на сервер, бот в списке, поле очищено', async () => {
    const requests = botsServer([], {
      'POST /api/bots': () => ({ status: 201, body: { bot: bot() } }),
    });
    const { wrapper } = await openApp('/bots');

    await wrapper.find('[data-test="bot-token"]').setValue(` ${TOKEN} `);
    await wrapper.find('[data-test="connect-bot"]').trigger('submit');
    await flushPromises();

    const post = requests.find((request) => request.method === 'POST');
    expect(post?.body).toEqual({ token: TOKEN });
    const rows = wrapper.findAll('[data-test="bot-row"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text()).toContain('@Shop_bot');
    expect(rows[0]?.text()).toContain('Подключён');
    expect(wrapper.find<HTMLInputElement>('[data-test="bot-token"]').element.value).toBe('');
    // Токен не показывается на странице.
    expect(wrapper.text()).not.toContain(TOKEN);
  });

  it('токен не того вида: ошибка у поля, запроса нет', async () => {
    const requests = botsServer([]);
    const { wrapper } = await openApp('/bots');

    await wrapper.find('[data-test="bot-token"]').setValue('не токен');
    await wrapper.find('[data-test="connect-bot"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="token-error"]').text()).toContain('BotFather');
    expect(requests.some((request) => request.method === 'POST')).toBe(false);
  });

  it.each([
    ['invalid_bot_token', 400, 'Telegram не принял токен'],
    ['bot_already_connected', 409, 'уже подключён'],
    ['bot_taken', 409, 'другом аккаунте'],
    ['bot_limit_reached', 409, '10'],
    ['messenger_unavailable', 502, 'Telegram не отвечает'],
    ['bots_disabled', 503, 'выключено'],
  ])('ошибка сервера %s: понятный текст', async (code, status, text) => {
    botsServer([], { 'POST /api/bots': () => ({ status, body: { error: code } }) });
    const { wrapper } = await openApp('/bots');

    await wrapper.find('[data-test="bot-token"]').setValue(TOKEN);
    await wrapper.find('[data-test="connect-bot"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="connect-error"]').text()).toContain(text);
  });

  it('подключение выключено на сервере: предупреждение, формы нет', async () => {
    botsServer([], {}, false);
    const { wrapper } = await openApp('/bots');

    expect(wrapper.find('[data-test="bots-disabled"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="connect-bot"]').exists()).toBe(false);
  });

  it('статус «Отключён» и кнопки отключения нет у отключённого бота', async () => {
    botsServer([bot({ status: 'disconnected' })]);
    const { wrapper } = await openApp('/bots');

    const row = wrapper.find('[data-test="bot-row"]');
    expect(row.text()).toContain('Отключён');
    expect(row.find('[data-test="disconnect-bot"]').exists()).toBe(false);
  });

  it('привязка к сайтам: отмеченные сайты уходят на сервер', async () => {
    const requests = botsServer([bot({ siteIds: [OTHER_SITE_ID] })], {
      [`PUT /api/bots/${BOT_ID}/sites`]: (body) => ({
        body: { bot: bot(body as Partial<ClientBot>) },
      }),
    });
    const { wrapper } = await openApp('/bots');

    const boxes = wrapper.findAll<HTMLInputElement>('[data-test="bot-site"]');
    expect(boxes.map((box) => box.element.checked)).toEqual([true, false]);
    // Сайты по алфавиту: other.ru, site.ru.
    await boxes[1]?.setValue(true);
    await wrapper.find('[data-test="save-sites"]').trigger('click');
    await flushPromises();

    const put = requests.find((request) => request.path === `/api/bots/${BOT_ID}/sites`);
    expect(put?.method).toBe('PUT');
    expect(put?.body).toEqual({ siteIds: [OTHER_SITE_ID, SITE_ID] });
    expect(wrapper.find('[data-test="sites-saved"]').exists()).toBe(true);
  });

  // TASK-025 (замечание reviewer TASK-024): сайт, отмеченный у одного бота, снимается сервером
  // с другого бота того же мессенджера. Список перезагружается, устаревших галочек нет.
  it('после «Сохранить сайты» список ботов перезагружается', async () => {
    const OTHER_BOT_ID = '67676767-6767-4767-8767-676767676767';
    let current = [
      bot({ siteIds: [SITE_ID] }),
      bot({ id: OTHER_BOT_ID, username: 'Other_bot', siteIds: [] }),
    ];
    const requests = botsServer([], {
      'GET /api/bots': () => ({ body: { bots: current, enabled: true } }),
      [`PUT /api/bots/${OTHER_BOT_ID}/sites`]: () => {
        current = [
          bot({ siteIds: [] }),
          bot({ id: OTHER_BOT_ID, username: 'Other_bot', siteIds: [SITE_ID] }),
        ];
        return { body: { bot: current[1] } };
      },
    });
    const { wrapper } = await openApp('/bots');
    const rows = () => wrapper.findAll('[data-test="bot-row"]');
    const checked = (index: number) =>
      rows()
        [index]?.findAll<HTMLInputElement>('[data-test="bot-site"]')
        .map((box) => box.element.checked);
    // Сайты по алфавиту: other.ru, site.ru.
    expect(checked(0)).toEqual([false, true]);

    await rows()[1]?.findAll('[data-test="bot-site"]')[1]?.setValue(true);
    await rows()[1]?.find('[data-test="save-sites"]').trigger('click');
    await flushPromises();

    expect(requests.filter((request) => request.path === '/api/bots')).toHaveLength(2);
    expect(checked(0)).toEqual([false, false]);
    expect(checked(1)).toEqual([false, true]);
    expect(rows()[1]?.find('[data-test="sites-saved"]').exists()).toBe(true);
  });

  it('приветствие: сохраняется текст; пустое не отправляется', async () => {
    const requests = botsServer([bot()], {
      [`PUT /api/bots/${BOT_ID}`]: (body) => ({ body: { bot: bot(body as Partial<ClientBot>) } }),
    });
    const { wrapper } = await openApp('/bots');

    const welcome = wrapper.find('[data-test="welcome-text"]');
    expect(welcome.attributes('maxlength')).toBe('1000');
    await welcome.setValue('   ');
    await wrapper.find('[data-test="save-welcome"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="welcome-error"]').exists()).toBe(true);
    expect(requests.some((request) => request.method === 'PUT')).toBe(false);

    await welcome.setValue('Добрый день!');
    await wrapper.find('[data-test="save-welcome"]').trigger('click');
    await flushPromises();
    const put = requests.find((request) => request.method === 'PUT');
    expect(put?.body).toEqual({ welcomeText: 'Добрый день!' });
    expect(wrapper.find('[data-test="welcome-saved"]').exists()).toBe(true);
  });

  it('отключение с подтверждением: статус меняется', async () => {
    const requests = botsServer([bot()], {
      [`POST /api/bots/${BOT_ID}/disconnect`]: () => ({
        body: { bot: bot({ status: 'disconnected' }) },
      }),
    });
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const { wrapper } = await openApp('/bots');

    await wrapper.find('[data-test="disconnect-bot"]').trigger('click');
    await flushPromises();

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('@Shop_bot'));
    expect(requests.some((request) => request.path.endsWith('/disconnect'))).toBe(true);
    expect(wrapper.find('[data-test="bot-row"]').text()).toContain('Отключён');
  });

  it('удаление: отменено — запроса нет; подтверждено — бот пропадает', async () => {
    const requests = botsServer([bot()], {
      // Настоящий сервер отвечает 204; Response заглушки с телом 204 не создаётся, поэтому 200.
      [`DELETE /api/bots/${BOT_ID}`]: () => ({ status: 200 }),
    });
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    const { wrapper } = await openApp('/bots');

    await wrapper.find('[data-test="delete-bot"]').trigger('click');
    await flushPromises();
    expect(requests.some((request) => request.method === 'DELETE')).toBe(false);
    // TASK-033: вопрос говорит, что стирается сразу: чаты, сообщения, визиты, привязки.
    expect(confirm).toHaveBeenCalledWith(
      'Удалить бота @Shop_bot? Сразу и без возврата удалятся его чаты, все сообщения ' +
        'посетителей, визиты, с которых начинались чаты, и привязки к сайтам.',
    );

    confirm.mockReturnValue(true);
    await wrapper.find('[data-test="delete-bot"]').trigger('click');
    await flushPromises();
    expect(requests.some((request) => request.method === 'DELETE')).toBe(true);
    expect(wrapper.findAll('[data-test="bot-row"]')).toHaveLength(0);
  });

  it('домен сайта с разметкой выводится текстом', async () => {
    fakeServer({
      'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
      'GET /api/bots': () => ({ body: { bots: [bot()], enabled: true } }),
      'GET /api/sites': () => ({ body: { sites: [site(SITE_ID, XSS)] } }),
    });
    const { wrapper } = await openApp('/bots');

    expect(wrapper.text()).toContain(XSS);
    expect(document.querySelectorAll('img').length).toBe(0);
  });

  it('ответ сервера не той формы: ошибка на странице, ботов не показываем', async () => {
    fakeServer({
      'GET /api/me': () => ({ body: meWith(ACCOUNT_A) }),
      'GET /api/bots': () => ({
        body: { bots: [{ ...bot(), username: 'bad name' }], enabled: true },
      }),
      'GET /api/sites': () => ({ body: { sites } }),
    });
    const { wrapper } = await openApp('/bots');

    expect(wrapper.find('[data-test="page-error"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-test="bot-row"]')).toHaveLength(0);
  });
});
