import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { defaultWidgetSettings, type Site, type WidgetSettings } from '@saas/shared';
import { session, forgetSession } from '../src/session.ts';
import { embedCode } from '../src/embed-code.ts';
import {
  ACCOUNT_A,
  fakeServer,
  meWith,
  unauthorized,
  type FakeHandler,
} from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-021, tester: тексты клиента выводятся текстом, ошибки сервера при сохранении,
// отказ в доступе (member), 401 на сохранении, неверный ответ сервера.

const SITE_ID = '44444444-4444-4444-8444-444444444444';
const SITE_KEY = 'AbCdEfGhIjKlMnOpQrStUv12';
const SCRIPT = '<script>window.__xss = 1</script>';
const IMG = '"><img src=x onerror="window.__xss=1">';

function site(change: Partial<Site> = {}): Site {
  return {
    id: SITE_ID,
    domain: 'site.ru',
    siteKey: SITE_KEY,
    metrikaCounterId: null,
    installation: { status: 'not_found', lastSeenAt: null },
    createdAt: '2026-12-01T10:00:00.000Z',
    ...change,
  };
}

const me = () => ({ body: meWith(ACCOUNT_A) });

beforeAll(async () => {
  await import('../src/pages/SitesPage.vue');
  await import('../src/pages/SitePage.vue');
}, 60_000);

beforeEach(() => {
  forgetSession();
  delete (window as { __xss?: unknown }).__xss;
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function siteServer(
  settings: WidgetSettings = defaultWidgetSettings,
  extra: Record<string, FakeHandler> = {},
  siteValue: Site = site(),
) {
  return fakeServer({
    'GET /api/me': me,
    [`GET /api/sites/${SITE_ID}`]: () => ({
      body: { site: siteValue, widgetScriptUrl: 'https://cabinet.example/widget.js' },
    }),
    [`GET /api/sites/${SITE_ID}/widget-settings`]: () => ({ body: { settings } }),
    [`PUT /api/sites/${SITE_ID}/widget-settings`]: (body) => ({ body }),
    ...extra,
  });
}

function scriptsInBody(): number {
  return document.body.querySelectorAll('script, img, iframe').length;
}

describe('тексты клиента с <script> выводятся текстом', () => {
  it('все тексты настроек с разметкой: в полях формы как значение, в предпросмотре как текст', async () => {
    const settings = structuredClone(defaultWidgetSettings);
    settings.button.content = 'text';
    settings.button.text = '<script>x</script>';
    settings.chooser.title = SCRIPT;
    settings.chooser.text = IMG;
    settings.timerPopup.title = SCRIPT;
    settings.timerPopup.text = IMG;
    settings.exitPopup.title = SCRIPT;
    settings.exitPopup.text = IMG;
    siteServer(settings);

    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    const value = (path: string) =>
      wrapper.find<HTMLInputElement | HTMLTextAreaElement>(`[data-test="setting-${path}"]`).element
        .value;
    expect(value('button.text')).toBe('<script>x</script>');
    expect(value('chooser.title')).toBe(SCRIPT);
    expect(value('chooser.text')).toBe(IMG);
    expect(value('timerPopup.title')).toBe(SCRIPT);
    expect(value('timerPopup.text')).toBe(IMG);
    expect(value('exitPopup.title')).toBe(SCRIPT);
    expect(value('exitPopup.text')).toBe(IMG);

    const preview = wrapper.find('[data-test="preview"]');
    expect(preview.text()).toContain(SCRIPT);
    expect(preview.text()).toContain(IMG);
    expect(preview.text()).toContain('<script>x</script>');
    expect(scriptsInBody()).toBe(0);
    expect((window as { __xss?: unknown }).__xss).toBeUndefined();
  });

  it('ввод <script> в поле формы: предпросмотр показывает текст, в запросе строка как есть', async () => {
    const requests = siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="setting-chooser.title"]').setValue(SCRIPT);
    await flushPromises();
    expect(wrapper.find('[data-test="preview"]').text()).toContain(SCRIPT);
    expect(scriptsInBody()).toBe(0);

    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    const put = requests.find(
      (request) => request.method === 'PUT' && request.path.endsWith('/widget-settings'),
    );
    expect((put?.body as { settings: WidgetSettings }).settings.chooser.title).toBe(SCRIPT);
    expect(wrapper.find('[data-test="widget-status"]').text()).toContain('Сохранено');
    expect(scriptsInBody()).toBe(0);
  });

  it('домен с разметкой на странице сайта: заголовок текстом', async () => {
    siteServer(defaultWidgetSettings, {}, site({ domain: IMG }));
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);
    expect(wrapper.find('h1').text()).toBe(IMG);
    expect(scriptsInBody()).toBe(0);
  });

  it('код вставки: кавычки и < > в адресе и ключе экранируются, атрибут не ломается', () => {
    const code = embedCode('https://x.test/w.js"><script>alert(1)</script>', 'k"&<>');
    expect(code).toBe(
      '<script async src="https://x.test/w.js&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;" data-site-key="k&quot;&amp;&lt;&gt;"></script>',
    );
    expect(code.match(/<script/g)).toHaveLength(1);
  });
});

describe('ошибки сервера при сохранении настроек', () => {
  it.each([
    [400, { error: 'validation_error', fields: ['settings.button.color'] }, 'Проверьте'],
    [404, { error: 'not_found' }, 'Не найдено'],
    [500, { error: 'internal_error' }, 'ошибка'],
    [403, { error: 'forbidden' }, 'Нет доступа'],
    [502, {}, 'Что-то пошло не так'],
  ])('ответ %i: текст ошибки, «Сохранено» нет', async (status, body, text) => {
    siteServer(defaultWidgetSettings, {
      [`PUT /api/sites/${SITE_ID}/widget-settings`]: () => ({ status, body }),
    });
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="widget-error"]').text()).toContain(text);
    expect(wrapper.find('[data-test="widget-status"]').exists()).toBe(false);
  });

  it('нет связи с сервером: понятный текст', async () => {
    siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="widget-error"]').text()).toContain('Нет связи');
  });

  it('сервер вернул настройки не по схеме: ошибка, а не «Сохранено»', async () => {
    siteServer(defaultWidgetSettings, {
      [`PUT /api/sites/${SITE_ID}/widget-settings`]: () => ({
        body: { settings: { style: 'strict' } },
      }),
    });
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="widget-error"]').text()).toContain('непонятный ответ');
    expect(wrapper.find('[data-test="widget-status"]').exists()).toBe(false);
  });

  it('401 при сохранении настроек: переход на вход с next, сессия сброшена', async () => {
    siteServer(defaultWidgetSettings, {
      [`PUT /api/sites/${SITE_ID}/widget-settings`]: () => unauthorized,
    });
    const { wrapper, router } = await openApp(`/sites/${SITE_ID}`);
    expect(session.me).not.toBeNull();

    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    expect(session.me).toBeNull();
    expect(router.currentRoute.value.name).toBe('login');
    expect(router.currentRoute.value.query['next']).toBe(`/sites/${SITE_ID}`);
  });

  it('настройки сайта не пришли (404): страница показывает «Не найдено», формы нет', async () => {
    siteServer(defaultWidgetSettings, {
      [`GET /api/sites/${SITE_ID}/widget-settings`]: () => ({
        status: 404,
        body: { error: 'not_found' },
      }),
    });
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);
    expect(wrapper.find('[data-test="page-error"]').text()).toContain('Не найдено');
    expect(wrapper.find('[data-test="widget-form"]').exists()).toBe(false);
  });
});

describe('форма настроек: граничные значения до отправки', () => {
  it.each([
    ['button.color', '#FFF', '#RRGGBB'],
    ['button.color', '#GGGGGG', '#RRGGBB'],
    ['button.offsetX', '201', 'от 0 до 200'],
    ['button.offsetY', '-1', 'от 0 до 200'],
    ['timerPopup.minutes', '0', 'от 1 до 60'],
    ['timerPopup.minutes', '61', 'от 1 до 60'],
    ['button.text', 'я'.repeat(31), 'Не длиннее 30'],
    ['chooser.text', 'я'.repeat(301), 'Не длиннее 300'],
  ])('%s = %j: ошибка у поля, запроса нет', async (path, value, message) => {
    const requests = siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find(`[data-test="setting-${path}"]`).setValue(value);
    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find(`[data-test="error-${path}"]`).text()).toContain(message);
    expect(
      requests.some(
        (request) => request.method === 'PUT' && request.path.endsWith('/widget-settings'),
      ),
    ).toBe(false);
  });
});

describe('сайты: отказы сервера', () => {
  it('удаление получает 403 (member): «Нет доступа», сайт остаётся в списке', async () => {
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [site()] } }),
      [`DELETE /api/sites/${SITE_ID}`]: () => ({ status: 403, body: { error: 'forbidden' } }),
    });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="delete-site"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="page-error"]').text()).toContain('Нет доступа');
    expect(wrapper.findAll('[data-test="site-row"]')).toHaveLength(1);
  });

  it('добавление: 409 domain_taken, понятный текст, поле не очищено', async () => {
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [site()] } }),
      'POST /api/sites': () => ({ status: 409, body: { error: 'domain_taken' } }),
    });
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="new-domain"]').setValue('site.ru');
    await wrapper.find('[data-test="add-site"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="add-error"]').text()).toContain('уже есть');
    expect(wrapper.find<HTMLInputElement>('[data-test="new-domain"]').element.value).toBe(
      'site.ru',
    );
    expect(wrapper.findAll('[data-test="site-row"]')).toHaveLength(1);
  });

  it('добавление: 403 member, понятный текст, список не меняется', async () => {
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [] } }),
      'POST /api/sites': () => ({ status: 403, body: { error: 'forbidden' } }),
    });
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="new-domain"]').setValue('new.ru');
    await wrapper.find('[data-test="add-site"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="add-error"]').text()).toContain('Нет доступа');
    expect(wrapper.findAll('[data-test="site-row"]')).toHaveLength(0);
  });

  it.each(['user@site.ru', 'site.ru:443', '//site.ru', 'my_site.ru', '[::1]'])(
    'добавление %j: ошибка у поля, запроса нет',
    async (domain) => {
      const requests = fakeServer({
        'GET /api/me': me,
        'GET /api/sites': () => ({ body: { sites: [] } }),
      });
      const { wrapper } = await openApp('/sites');

      await wrapper.find('[data-test="new-domain"]').setValue(domain);
      await wrapper.find('[data-test="add-site"]').trigger('submit');
      await flushPromises();

      expect(wrapper.find('[data-test="domain-error"]').text()).toContain('домен');
      expect(requests.some((request) => request.method === 'POST')).toBe(false);
    },
  );

  it('добавление IDN: в запросе punycode', async () => {
    const requests = fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [] } }),
      'POST /api/sites': () => ({
        status: 201,
        body: { site: site({ domain: 'xn--e1afmkfd.xn--p1ai' }) },
      }),
    });
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="new-domain"]').setValue('Пример.РФ');
    await wrapper.find('[data-test="add-site"]').trigger('submit');
    await flushPromises();

    const post = requests.find((request) => request.method === 'POST');
    expect(post?.body).toEqual({ domain: 'xn--e1afmkfd.xn--p1ai', metrikaCounterId: null });
  });

  it('изменение сайта: 409 domain_taken, текст ошибки, «Сохранено» нет', async () => {
    siteServer(defaultWidgetSettings, {
      [`PUT /api/sites/${SITE_ID}`]: () => ({ status: 409, body: { error: 'domain_taken' } }),
    });
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="site-domain"]').setValue('other.ru');
    await wrapper.find('[data-test="site-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="site-error"]').text()).toContain('уже есть');
    expect(wrapper.find('h1').text()).toBe('site.ru');
  });

  it('список: ответ сервера не по схеме (ключ сайта неверный): ошибка страницы', async () => {
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [{ ...site(), siteKey: 'short' }] } }),
    });
    const { wrapper } = await openApp('/sites');
    expect(wrapper.find('[data-test="page-error"]').text()).toContain('непонятный ответ');
    expect(wrapper.findAll('[data-test="site-row"]')).toHaveLength(0);
  });
});
