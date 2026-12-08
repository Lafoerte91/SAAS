import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { defaultWidgetSettings, type Site, type WidgetSettings } from '@saas/shared';
import { session, forgetSession } from '../src/session.ts';
import {
  ACCOUNT_A,
  fakeServer,
  meWith,
  unauthorized,
  type FakeHandler,
} from './helpers/fake-server.ts';
import { closeApps, openApp } from './helpers/open-app.ts';

// TASK-021: страницы «Сайты» и «Сайт» (код для вставки, инструкции, настройки виджета),
// общая обработка ответа 401.

const SITE_ID = '44444444-4444-4444-8444-444444444444';
const SITE_KEY = 'AbCdEfGhIjKlMnOpQrStUv12';
const XSS = '<img src=x onerror=alert(1)>';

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

// Прогрев со своим пределом: первая загрузка страниц (разбор .vue) под нагрузкой
// параллельных файлов дольше обычного предела одного теста.
beforeAll(async () => {
  await import('../src/pages/SitesPage.vue');
  await import('../src/pages/SitePage.vue');
}, 60_000);

beforeEach(() => {
  forgetSession();
});

afterEach(() => {
  closeApps();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('страница «Сайты»', () => {
  it('список со статусом установки и временем сигнала', async () => {
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({
        body: {
          sites: [
            site({
              installation: { status: 'installed', lastSeenAt: '2026-12-05T08:30:00.000Z' },
            }),
            site({ id: '55555555-5555-4555-8555-555555555555', domain: 'other.ru' }),
          ],
        },
      }),
    });

    const { wrapper } = await openApp('/sites');

    expect(wrapper.find('h1').text()).toBe('Сайты');
    const rows = wrapper.findAll('[data-test="site-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.text()).toContain('site.ru');
    expect(rows[0]?.text()).toContain('Установлен');
    expect(rows[0]?.text()).toContain('05.12.2026');
    expect(rows[1]?.text()).toContain('Не найден');
  });

  it('добавление: запрос с доменом, сайт появляется в списке', async () => {
    const requests = fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [] } }),
      'POST /api/sites': () => ({ status: 201, body: { site: site({ domain: 'new.ru' }) } }),
    });
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="new-domain"]').setValue(' New.ru ');
    await wrapper.find('[data-test="add-site"]').trigger('submit');
    await flushPromises();

    const post = requests.find((request) => request.method === 'POST');
    expect(post?.body).toEqual({ domain: 'new.ru', metrikaCounterId: null });
    expect(wrapper.findAll('[data-test="site-row"]')).toHaveLength(1);
    expect(wrapper.text()).toContain('new.ru');
  });

  it('адрес вместо домена: ошибка у поля, запроса нет', async () => {
    const requests = fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [] } }),
    });
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="new-domain"]').setValue('https://site.ru/page');
    await wrapper.find('[data-test="add-site"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="domain-error"]').text()).toContain('только домен');
    expect(requests.some((request) => request.method === 'POST')).toBe(false);
  });

  it('ошибка сервера при добавлении: понятный текст (предел сайтов)', async () => {
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [] } }),
      'POST /api/sites': () => ({ status: 409, body: { error: 'site_limit_reached' } }),
    });
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="new-domain"]').setValue('new.ru');
    await wrapper.find('[data-test="add-site"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="add-error"]').text()).toContain('50');
  });

  it('удаление с подтверждением: запрос DELETE, сайт пропадает', async () => {
    const requests = fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [site()] } }),
      // Настоящий сервер отвечает 204; Response заглушки с телом 204 не создаётся, поэтому 200.
      [`DELETE /api/sites/${SITE_ID}`]: () => ({ status: 200 }),
    });
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="delete-site"]').trigger('click');
    await flushPromises();

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('site.ru'));
    expect(requests.some((request) => request.method === 'DELETE')).toBe(true);
    expect(wrapper.findAll('[data-test="site-row"]')).toHaveLength(0);
  });

  it('удаление отменено: запроса нет', async () => {
    const requests = fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [site()] } }),
    });
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    const { wrapper } = await openApp('/sites');

    await wrapper.find('[data-test="delete-site"]').trigger('click');
    await flushPromises();

    expect(requests.some((request) => request.method === 'DELETE')).toBe(false);
    expect(wrapper.findAll('[data-test="site-row"]')).toHaveLength(1);
  });

  it('домен с разметкой выводится текстом', async () => {
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => ({ body: { sites: [site({ domain: XSS })] } }),
    });
    const { wrapper } = await openApp('/sites');

    expect(wrapper.text()).toContain(XSS);
    expect(document.querySelectorAll('img').length).toBe(0);
  });
});

// Сервер для страницы сайта. saved: что пришло в PUT настроек.
function siteServer(settings: WidgetSettings = defaultWidgetSettings) {
  const handlers: Record<string, FakeHandler> = {
    'GET /api/me': me,
    [`GET /api/sites/${SITE_ID}`]: () => ({
      body: { site: site(), widgetScriptUrl: 'https://cabinet.example/widget.js' },
    }),
    [`GET /api/sites/${SITE_ID}/widget-settings`]: () => ({ body: { settings } }),
    [`PUT /api/sites/${SITE_ID}/widget-settings`]: (body) => ({ body }),
    [`PUT /api/sites/${SITE_ID}`]: (body) => ({
      body: { site: site(body as Partial<Site>) },
    }),
  };
  return fakeServer(handlers);
}

const EMBED = `<script async src="https://cabinet.example/widget.js" data-site-key="${SITE_KEY}"></script>`;

describe('страница сайта: код для вставки и инструкции', () => {
  it('код одной строкой с адресом скрипта из ответа сервера и ключом сайта', async () => {
    siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    expect(wrapper.find('h1').text()).toContain('site.ru');
    const code = wrapper.find<HTMLTextAreaElement>('[data-test="embed-code"]');
    expect(code.element.value).toBe(EMBED);
    expect(code.element.value).not.toContain('\n');
  });

  it('кнопка «Скопировать» кладёт код в буфер обмена', async () => {
    siteServer();
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="copy-code"]').trigger('click');
    await flushPromises();

    expect(writeText).toHaveBeenCalledWith(EMBED);
    expect(wrapper.find('[data-test="copy-status"]').text()).toContain('Скопировано');
  });

  it('буфер обмена недоступен: подсказка скопировать вручную', async () => {
    siteServer();
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="copy-code"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-test="copy-status"]').text()).toContain('вручную');
  });

  it('инструкции: HTML, Tilda, WordPress, 1С-Битрикс и цели Метрики', async () => {
    siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    const text = wrapper.find('[data-test="instructions"]').text();
    for (const part of ['HTML', 'Tilda', 'WordPress', '1С-Битрикс', 'JavaScript-событие']) {
      expect(text).toContain(part);
    }
    // TASK-023: пункты меню по официальной справке Tilda и переводу WordPress.
    expect(text).toContain('«HTML-код для вставки внутрь head»');
    expect(text).toContain('«Редактор тем»');
    for (const goal of [
      'bh_widget_open',
      'bh_click_telegram',
      'bh_click_max',
      'bh_popup_timer_show',
      'bh_popup_exit_show',
    ]) {
      expect(text).toContain(goal);
    }
  });

  it('изменение домена и счётчика: запрос PUT', async () => {
    const requests = siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="site-domain"]').setValue('new.ru');
    await wrapper.find('[data-test="site-counter"]').setValue('12345');
    await wrapper.find('[data-test="site-form"]').trigger('submit');
    await flushPromises();

    const put = requests.find(
      (request) => request.method === 'PUT' && request.path === `/api/sites/${SITE_ID}`,
    );
    expect(put?.body).toEqual({ domain: 'new.ru', metrikaCounterId: '12345' });
  });

  it('счётчик с буквами: ошибка у поля, запроса нет', async () => {
    const requests = siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="site-counter"]').setValue('12ab');
    await wrapper.find('[data-test="site-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="counter-error"]').text()).toContain('цифр');
    expect(
      requests.some(
        (request) => request.path === `/api/sites/${SITE_ID}` && request.method === 'PUT',
      ),
    ).toBe(false);
  });

  it('сайт не найден (чужой или удалён): сообщение', async () => {
    fakeServer({ 'GET /api/me': me });
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    expect(wrapper.find('[data-test="page-error"]').text()).toContain('Не найдено');
  });
});

describe('страница сайта: настройки виджета', () => {
  it('сохранение: запрос с настройками из формы', async () => {
    const requests = siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="setting-button.color"]').setValue('#ff0000');
    await wrapper.find('[data-test="setting-chooser.title"]').setValue('Пишите');
    await wrapper.find('[data-test="setting-timerPopup.enabled"]').setValue(true);
    await wrapper.find('[data-test="setting-timerPopup.minutes"]').setValue('5');
    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    const put = requests.find(
      (request) => request.path.endsWith('/widget-settings') && request.method === 'PUT',
    );
    const expected = structuredClone(defaultWidgetSettings);
    expected.button.color = '#ff0000';
    expected.chooser.title = 'Пишите';
    expected.timerPopup.enabled = true;
    expected.timerPopup.minutes = 5;
    expect(put?.body).toEqual({ settings: expected });
    expect(wrapper.find('[data-test="widget-status"]').text()).toContain('Сохранено');
  });

  it('неверные значения: ошибки у полей, запроса нет', async () => {
    const requests = siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="setting-button.color"]').setValue('red');
    await wrapper.find('[data-test="setting-chooser.title"]').setValue('');
    await wrapper.find('[data-test="widget-form"]').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[data-test="error-button.color"]').text()).toContain('#RRGGBB');
    expect(wrapper.find('[data-test="error-chooser.title"]').text()).toContain('Введите текст');
    expect(
      requests.some(
        (request) => request.path.endsWith('/widget-settings') && request.method === 'PUT',
      ),
    ).toBe(false);
  });

  it('предпросмотр: кнопка цветом из формы, текст окна выбора, слева или справа', async () => {
    siteServer();
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    await wrapper.find('[data-test="setting-button.color"]').setValue('#00aa00');
    await wrapper.find('[data-test="setting-chooser.title"]').setValue('Заголовок окна');
    await wrapper.find('[data-test="setting-button.corner"]').setValue('bottom-left');
    await flushPromises();

    const preview = wrapper.find('[data-test="preview"]');
    expect(preview.text()).toContain('Заголовок окна');
    expect(preview.find('[data-test="preview-button"]').attributes('style')).toMatch(
      /#00aa00|0, 170, 0/i,
    );
    expect(preview.classes()).toContain('corner-left');
  });

  it('тексты клиента с разметкой в предпросмотре выводятся текстом', async () => {
    const settings = structuredClone(defaultWidgetSettings);
    settings.chooser.title = XSS;
    settings.button.content = 'text';
    settings.button.text = '<b>жирный</b>';
    siteServer(settings);
    const { wrapper } = await openApp(`/sites/${SITE_ID}`);

    const preview = wrapper.find('[data-test="preview"]');
    expect(preview.text()).toContain(XSS);
    expect(preview.text()).toContain('<b>жирный</b>');
    expect(document.querySelectorAll('img').length).toBe(0);
    expect(preview.find('b').exists()).toBe(false);
  });
});

describe('ответ 401 на любой запрос кабинета', () => {
  it('сессия в памяти сброшена, переход на вход с next', async () => {
    let expired = false;
    fakeServer({
      'GET /api/me': me,
      'GET /api/sites': () => (expired ? unauthorized : { body: { sites: [site()] } }),
      [`GET /api/sites/${SITE_ID}`]: () => unauthorized,
    });
    const { wrapper, router } = await openApp('/sites');
    expect(session.me).not.toBeNull();
    expired = true;

    await router.push(`/sites/${SITE_ID}?x=1`);
    await flushPromises();

    expect(session.me).toBeNull();
    expect(router.currentRoute.value.name).toBe('login');
    expect(router.currentRoute.value.query['next']).toBe(`/sites/${SITE_ID}?x=1`);
    expect(wrapper.find('h1').text()).toBe('Вход');
  });

  it('неверный пароль при входе (401 invalid_credentials): остаёмся на входе с текстом ошибки', async () => {
    fakeServer({
      'GET /api/me': () => unauthorized,
      'POST /api/auth/login': () => ({ status: 401, body: { error: 'invalid_credentials' } }),
    });
    const { wrapper, router } = await openApp('/login?next=/sites');

    await wrapper.find('[data-test="email"]').setValue('user@example.test');
    await wrapper.find('[data-test="password"]').setValue('пароль');
    await wrapper.find('form').trigger('submit');
    await flushPromises();

    expect(router.currentRoute.value.name).toBe('login');
    expect(router.currentRoute.value.query['next']).toBe('/sites');
    expect(wrapper.find('[data-test="error"]').text()).toContain('Неверная почта или пароль');
  });
});
