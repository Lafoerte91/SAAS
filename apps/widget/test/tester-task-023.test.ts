import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WidgetSettings } from '@saas/shared';
import { startWidget, type WidgetHandle } from '../src/widget.ts';
import {
  API,
  COUNTER,
  find,
  goalsSent,
  mouseLeavesTop,
  openWindowKind,
  pressEscape,
  settingsWith,
  shadow,
  SITE_KEY,
  stubMetrika,
  stubPhone,
  stubServer,
  VISIT_CODE,
} from './helpers.ts';

// TASK-023, tester: граничные случаи и защита виджета на чужом сайте.
// Внешние сервисы (сервер виджета, Метрика, t.me) только заглушки, сети нет.

const MINUTE = 60_000;
const START = new Date('2026-12-07T10:00:00Z');

let widgets: WidgetHandle[] = [];
let consoleCalls: unknown[][] = [];
let pageErrors: unknown[] = [];

const onPageError = (event: Event) => pageErrors.push(event);

async function loadPage(): Promise<WidgetHandle> {
  const widget = await startWidget({ siteKey: SITE_KEY, apiOrigin: API });
  widgets.push(widget);
  return widget;
}

function leavePage(): void {
  for (const widget of widgets) {
    widget?.stop();
  }
  widgets = [];
  document.body.replaceChildren();
}

function clearCookies(): void {
  for (const part of document.cookie.split(';')) {
    const name = part.split('=')[0]?.trim();
    if (name) {
      document.cookie = `${name}=; max-age=0; path=/`;
    }
  }
}

function widgetShown(): boolean {
  return document.querySelector('[data-bh-widget]') !== null;
}

type Recorded = { url: string; init: RequestInit };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

// Своя заглушка fetch: handler решает, что ответить, все запросы записываются.
function stubFetch(handler: (url: string, init: RequestInit) => Promise<Response>): Recorded[] {
  const calls: Recorded[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return handler(url, init);
  });
  return calls;
}

// Сервер с настройками и ответом на визит через delayMs (запрос можно отменить).
function serverWithSlowVisit(delayMs: number, body: unknown = settingsWith()): Recorded[] {
  return stubFetch((url, init) => {
    if (url.endsWith('/settings')) {
      return Promise.resolve(json(200, body));
    }
    if (url.endsWith('/visits')) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(json(201, { code: VISIT_CODE })), delayMs);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
}

type FakeTab = { opener: unknown; closed: boolean; location: { href: string } };

function stubNewTab(): FakeTab {
  const tab: FakeTab = { opener: window, closed: false, location: { href: 'about:blank' } };
  vi.stubGlobal(
    'open',
    vi.fn(() => tab),
  );
  return tab;
}

function visitsOf<T extends { url: string }>(calls: T[]): T[] {
  return calls.filter((call) => call.url.endsWith('/visits'));
}

function bodyOf(call: Recorded | undefined): unknown {
  const body = call?.init.body;
  return typeof body === 'string' ? JSON.parse(body) : body;
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  localStorage.clear();
  clearCookies();
  stubPhone(false);
  consoleCalls = [];
  pageErrors = [];
  for (const method of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push([method, ...args]);
    });
  }
  window.addEventListener('error', onPageError);
  window.addEventListener('unhandledrejection', onPageError);
});

afterEach(() => {
  leavePage();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.removeEventListener('error', onPageError);
  window.removeEventListener('unhandledrejection', onPageError);
  Reflect.deleteProperty(window, '__xss');
  // Виджет на чужом сайте молчит: ни консоли, ни ошибок страницы.
  expect(consoleCalls).toEqual([]);
  expect(pageErrors).toEqual([]);
});

describe('tester-task-023: XSS через тексты настроек', () => {
  // Короткие, чтобы влезть и в текст кнопки (до 30 символов).
  const payloads = [
    '<script>__xss=1</script>',
    '<img src=x onerror=__xss=2>',
    'javascript:__xss=3',
    '"><svg onload=__xss=4>',
  ];

  function expectNoInjectedMarkup(root: ParentNode): void {
    expect(root.querySelectorAll('img, script, iframe, object, embed, a, form').length).toBe(0);
    for (const element of root.querySelectorAll('*')) {
      for (const attribute of element.getAttributeNames()) {
        expect(attribute.startsWith('on')).toBe(false);
      }
    }
  }

  for (const payload of payloads) {
    it(`${payload}: во всех текстах выводится как текст и не выполняется`, async () => {
      stubServer({
        settings: {
          status: 200,
          body: settingsWith((s) => {
            s.button.content = 'text';
            s.button.text = payload;
            s.chooser = { title: payload, text: payload };
            s.timerPopup = {
              ...s.timerPopup,
              enabled: true,
              minutes: 1,
              title: payload,
              text: payload,
            };
            s.exitPopup = { ...s.exitPopup, enabled: true, title: payload, text: payload };
          }),
        },
      });
      stubNewTab();
      await loadPage();
      expect(find('.fab-text').textContent).toBe(payload);
      expect(find('.fab').getAttribute('aria-label')).toBe(payload);

      for (const show of [
        () => find('.fab').click(),
        () => vi.advanceTimersByTimeAsync(MINUTE),
        () => mouseLeavesTop(),
      ]) {
        await show();
        expect(openWindowKind()).not.toBeNull();
        expect(find('.title').textContent).toBe(payload);
        expect(find('.text').textContent).toBe(payload);
        expectNoInjectedMarkup(shadow());
        pressEscape();
      }
      await vi.advanceTimersByTimeAsync(1000);
      expectNoInjectedMarkup(document);
      expect(Reflect.get(window, '__xss')).toBeUndefined();
    });
  }

  const badUsernames: unknown[] = [
    'javascript:alert(1)',
    '<script>',
    'evil.com/x',
    'shop_bot?start=x',
    'shop_bot#x',
    'shop bot',
    '../../x',
    'shop_bot\n',
    'abcd',
    'a'.repeat(33),
    'бот_магазина',
    '',
    12345,
    null,
  ];

  it('имя бота неверного вида: виджета нет, ссылка t.me не собирается', async () => {
    for (const username of badUsernames) {
      const open = vi.fn(() => null);
      vi.stubGlobal('open', open);
      const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
      const calls = stubServer({
        settings: {
          status: 200,
          body: {
            ...(settingsWith() as object),
            messengers: [{ platform: 'telegram', username }],
          },
        },
      });
      await expect(loadPage()).resolves.toBeNull();
      expect(widgetShown()).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(visitsOf(calls)).toEqual([]);
      expect(open).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    }
  });

  it('одно неверное имя среди верных: весь ответ отклоняется (как схема сервера)', async () => {
    stubServer({
      settings: {
        status: 200,
        body: {
          ...(settingsWith() as object),
          messengers: [
            { platform: 'telegram', username: 'shop_bot' },
            { platform: 'telegram', username: 'javascript:alert(1)' },
          ],
        },
      },
    });
    await expect(loadPage()).resolves.toBeNull();
    expect(widgetShown()).toBe(false);
  });

  it('код визита неверного вида: ссылка без кода, разметка и параметры не попадают в адрес', async () => {
    for (const code of [
      'javascript:alert(1)',
      'Code0123456789a',
      'Code0123456789abc',
      'Code0123456789a&',
      'Code0123456789a#',
      '../../../../etc',
      '<img src=x>',
      12345,
      null,
    ]) {
      stubServer({ visits: { status: 201, body: { code } } });
      const tab = stubNewTab();
      await loadPage();
      find('.fab').click();
      find('.msg').click();
      await vi.advanceTimersByTimeAsync(5000);
      expect(tab.location.href).toBe('https://t.me/shop_bot');
      leavePage();
    }
  });
});

describe('tester-task-023: CSS-инъекция через цвет и отступы', () => {
  const bad: [string, (s: WidgetSettings) => void][] = [
    ['цвет словом', (s) => (s.button.color = 'red')],
    ['цвет 3 знака', (s) => (s.button.color = '#FFF')],
    ['цвет 7 знаков', (s) => (s.button.color = '#1234567')],
    ['цвет не hex', (s) => (s.button.color = '#12345G')],
    ['цвет с продолжением', (s) => (s.button.color = '#123456;background:url(//evil.test)')],
    ['цвет с закрытием блока', (s) => (s.button.color = '#123456}body{display:none')],
    ['цвет с пробелом', (s) => (s.button.color = ' #123456')],
    ['цвет с переводом строки', (s) => (s.button.color = '#123456\n')],
    ['expression()', (s) => (s.button.color = 'expression(alert(1))')],
    ['var()', (s) => (s.button.color = 'var(--x)')],
    ['url()', (s) => (s.button.color = 'url(javascript:alert(1))')],
    ['отступ строкой с CSS', (s) => Reflect.set(s.button, 'offsetX', '10px;}body{display:none')],
    ['отступ строкой-числом', (s) => Reflect.set(s.button, 'offsetY', '20')],
    ['отступ меньше 0', (s) => (s.button.offsetX = -1)],
    ['отступ больше 200', (s) => (s.button.offsetY = 201)],
    ['отступ дробный', (s) => (s.button.offsetX = 1.5)],
    ['отступ null', (s) => Reflect.set(s.button, 'offsetX', null)],
    ['угол чужой', (s) => Reflect.set(s.button, 'corner', 'top-left;}')],
    ['стиль чужой', (s) => Reflect.set(s, 'style', 'strict;}')],
  ];

  for (const [name, change] of bad) {
    it(`${name}: виджет не показывается, стилей на странице нет`, async () => {
      stubServer({ settings: { status: 200, body: settingsWith(change) } });
      await expect(loadPage()).resolves.toBeNull();
      expect(widgetShown()).toBe(false);
      expect(document.querySelectorAll('style').length).toBe(0);
    });
  }

  it('границы отступов 0 и 200 принимаются и идут в стили только числом с px', async () => {
    stubServer({
      settings: {
        status: 200,
        body: settingsWith((s) => {
          s.button.offsetX = 0;
          s.button.offsetY = 200;
          s.button.color = '#abcdef';
        }),
      },
    });
    await loadPage();
    const root = find('.bh');
    expect(root.style.getPropertyValue('--bh-x')).toBe('0px');
    expect(root.style.getPropertyValue('--bh-y')).toBe('200px');
    expect(root.style.getPropertyValue('--bh-accent')).toBe('#abcdef');
  });
});

describe('tester-task-023: ответ настроек и сеть', () => {
  const replies: [string, () => Promise<Response>][] = [
    ['404', async () => json(404, { error: 'not_found' })],
    ['429', async () => json(429, { error: 'too_many_requests' })],
    ['500', async () => json(500, { error: 'internal' })],
    ['503 с верным телом', async () => json(503, settingsWith())],
    ['200 не JSON (HTML)', async () => new Response('<html>oops</html>', { status: 200 })],
    ['200 пустое тело', async () => new Response('', { status: 200 })],
    ['200 null', async () => json(200, null)],
    ['200 массив', async () => json(200, [settingsWith()])],
    ['200 строка', async () => json(200, 'settings')],
    ['200 пустой объект', async () => json(200, {})],
    [
      '200 без мессенджеров',
      async () =>
        json(200, {
          settings: (settingsWith() as { settings: unknown }).settings,
          metrikaCounterId: null,
        }),
    ],
    [
      '200 огромный текст (2 МБ)',
      async () =>
        json(
          200,
          settingsWith((s) => (s.chooser.title = 'x'.repeat(2_000_000))),
        ),
    ],
    [
      '200 огромный список неверных мессенджеров',
      async () =>
        json(200, {
          ...(settingsWith() as object),
          messengers: Array.from({ length: 100_000 }, () => ({ platform: 'icq' })),
        }),
    ],
    ['сеть недоступна', () => Promise.reject(new TypeError('Failed to fetch'))],
    [
      'ответ оборвался при чтении тела',
      async () => {
        const body = new ReadableStream({
          start(controller) {
            controller.error(new TypeError('network error'));
          },
        });
        return new Response(body, { status: 200 });
      },
    ],
  ];

  for (const [name, reply] of replies) {
    it(`${name}: виджета нет, исключений и сообщений в консоли нет`, async () => {
      stubFetch((url) =>
        url.endsWith('/settings') ? reply() : Promise.resolve(new Response(null, { status: 204 })),
      );
      await expect(loadPage()).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(1000);
      expect(widgetShown()).toBe(false);
    });
  }

  it('огромное лишнее поле в верном ответе отбрасывается, виджет работает', async () => {
    stubFetch((url) =>
      Promise.resolve(
        url.endsWith('/settings')
          ? json(200, { ...(settingsWith() as object), junk: 'x'.repeat(3_000_000) })
          : new Response(null, { status: 204 }),
      ),
    );
    await loadPage();
    expect(widgetShown()).toBe(true);
  });

  it('все запросы падают (и сигнал загрузки): тихо, без необработанных ошибок', async () => {
    const calls = stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    await expect(loadPage()).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.map((call) => call.url)).toEqual([
      `${API}/api/widget/${SITE_KEY}/load`,
      `${API}/api/widget/${SITE_KEY}/settings`,
    ]);
  });

  it('события и визит при недоступной сети: тихо, переход к боту без кода', async () => {
    stubFetch((url) =>
      url.endsWith('/settings')
        ? Promise.resolve(
            json(
              200,
              settingsWith((s) => (s.exitPopup.enabled = true)),
            ),
          )
        : Promise.reject(new TypeError('Failed to fetch')),
    );
    const tab = stubNewTab();
    await loadPage();
    find('.fab').click();
    pressEscape();
    mouseLeavesTop();
    find('.msg').click();
    await vi.advanceTimersByTimeAsync(5000);
    expect(tab.location.href).toBe('https://t.me/shop_bot');
  });
});

describe('tester-task-023: запросы без cookie, тело text/plain', () => {
  it('load, settings, events, visits: credentials omit, без своих заголовков, тело строкой', async () => {
    const calls = stubFetch((url) => {
      if (url.endsWith('/settings')) {
        return Promise.resolve(json(200, settingsWith()));
      }
      if (url.endsWith('/visits')) {
        return Promise.resolve(json(201, { code: VISIT_CODE }));
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    stubMetrika();
    stubNewTab();
    await loadPage();
    find('.fab').click();
    find('.msg').click();
    await vi.advanceTimersByTimeAsync(5000);

    const paths = calls.map((call) => call.url.slice(`${API}/api/widget/${SITE_KEY}`.length));
    expect(paths).toEqual(['/load', '/settings', '/events', '/visits']);
    for (const call of calls) {
      expect(call.init.credentials).toBe('omit');
      expect(call.init.headers).toBeUndefined();
      expect(call.init.body === undefined || typeof call.init.body === 'string').toBe(true);
      // Тип тела ставит браузер: строка без своих заголовков это text/plain (простой запрос CORS).
      const type = new Request(call.url, call.init).headers.get('content-type');
      if (call.init.body === undefined) {
        expect(type).toBeNull();
      } else {
        expect(type?.toLowerCase().startsWith('text/plain')).toBe(true);
      }
    }
    expect(bodyOf(calls[2])).toEqual({ type: 'open' });
  });
});

describe('tester-task-023: хранилище браузера недоступно', () => {
  const timerOn = settingsWith((s) => {
    s.timerPopup = { ...s.timerPopup, enabled: true, minutes: 1 };
    s.exitPopup = { ...s.exitPopup, enabled: true };
  });

  function lockProperty(target: object, key: string, descriptor: PropertyDescriptor): () => void {
    const own = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, ...descriptor });
    return () => {
      Reflect.deleteProperty(target, key);
      if (own !== undefined) {
        Object.defineProperty(target, key, own);
      }
    };
  }

  async function worksNormally(): Promise<void> {
    stubServer({ settings: { status: 200, body: timerOn } });
    const tab = stubNewTab();
    await loadPage();
    expect(widgetShown()).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(openWindowKind()).toBe('timer');
    pressEscape();
    mouseLeavesTop();
    expect(openWindowKind()).toBe('exit');
    pressEscape();
    // Раз за визит действует и без хранилища (в памяти страницы).
    mouseLeavesTop();
    expect(openWindowKind()).toBeNull();
    find('.fab').click();
    find('.msg').click();
    await vi.advanceTimersByTimeAsync(5000);
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  }

  it('обращение к localStorage бросает SecurityError (приватный режим, запрет сайта)', async () => {
    const restore = lockProperty(window, 'localStorage', {
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    try {
      // Подмена действует: сам доступ к localStorage бросает.
      expect(() => window.localStorage).toThrow();
      await worksNormally();
    } finally {
      restore();
    }
  });

  it('localStorage.setItem бросает QuotaExceededError (старый Safari, приватный режим)', async () => {
    // Хранилище читается (пустое), запись бросает.
    const fullStorage = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('quota', 'QuotaExceededError');
      },
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const restore = lockProperty(window, 'localStorage', { get: () => fullStorage });
    try {
      expect(() => window.localStorage.setItem('x', '1')).toThrow();
      await worksNormally();
    } finally {
      restore();
    }
  });

  it('cookie отключены: чтение и запись document.cookie бросают', async () => {
    const restore = lockProperty(document, 'cookie', {
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
      set() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    try {
      expect(() => document.cookie).toThrow();
      await worksNormally();
      leavePage();
      // Метка в localStorage осталась: окно по таймеру больше не показывается.
      await loadPage();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(openWindowKind()).toBeNull();
    } finally {
      restore();
    }
  });

  it('cookie молча не сохраняются: окно по таймеру всё равно один раз (метка в localStorage)', async () => {
    const restore = lockProperty(document, 'cookie', { get: () => '', set: () => {} });
    try {
      stubServer({ settings: { status: 200, body: timerOn } });
      await loadPage();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(openWindowKind()).toBe('timer');
      leavePage();
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      await loadPage();
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(openWindowKind()).toBeNull();
    } finally {
      restore();
    }
  });

  it('в localStorage чужое или испорченное значение визита: новый визит без ошибок', async () => {
    for (const raw of ['{', 'null', '[]', '{"startedAt":"x"}', JSON.stringify({ startedAt: 1 })]) {
      localStorage.setItem('bh_widget_visit', raw);
      stubServer({ settings: { status: 200, body: timerOn } });
      await loadPage();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(openWindowKind()).toBe('timer');
      leavePage();
      localStorage.clear();
      clearCookies();
    }
  });
});

describe('tester-task-023: окно по таймеру на границах', () => {
  const timerOn = (minutes: number) => ({
    status: 200,
    body: settingsWith((s) => (s.timerPopup = { ...s.timerPopup, enabled: true, minutes })),
  });

  function act(): void {
    document.dispatchEvent(new Event('pointerdown'));
  }

  it('1 минута: за 1 мс до срока нет, ровно в срок есть', async () => {
    stubServer({ settings: timerOn(1) });
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(openWindowKind()).toBe('timer');
  });

  it('60 минут при активном посетителе: ровно в срок, не раньше', async () => {
    stubServer({ settings: timerOn(60) });
    await loadPage();
    for (let minute = 10; minute < 60; minute += 10) {
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      act();
    }
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(openWindowKind()).toBe('timer');
  });

  it('визит закончился до срока (30 минут без действий): окна нет; действие начинает новый отсчёт', async () => {
    stubServer({ settings: timerOn(40) });
    await loadPage();
    await vi.advanceTimersByTimeAsync(45 * MINUTE);
    expect(openWindowKind()).toBeNull();
    act();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    act();
    await vi.advanceTimersByTimeAsync(20 * MINUTE - 1);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(openWindowKind()).toBe('timer');
  });

  it('новая страница внутри визита: срок считается от начала визита', async () => {
    stubServer({ settings: timerOn(2) });
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE);
    leavePage();
    await vi.advanceTimersByTimeAsync(30_000);
    await loadPage();
    await vi.advanceTimersByTimeAsync(30_000 - 1);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(openWindowKind()).toBe('timer');
  });

  for (const [name, offset, sameVisit] of [
    ['за 1 с до 30 минут: тот же визит, окно сразу', -1000, true],
    ['ровно 30 минут: новый визит, отсчёт заново', 0, false],
    ['через 30 минут и 1 с: новый визит, отсчёт заново', 1000, false],
  ] as const) {
    it(`новая страница после простоя, ${name}`, async () => {
      stubServer({ settings: timerOn(2) });
      await loadPage();
      await vi.advanceTimersByTimeAsync(MINUTE);
      leavePage();
      // Последнее действие было при загрузке первой страницы (START).
      await vi.advanceTimersByTimeAsync(29 * MINUTE + offset);
      await loadPage();
      await vi.advanceTimersByTimeAsync(0);
      expect(openWindowKind()).toBe(sameVisit ? 'timer' : null);
      if (!sameVisit) {
        await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
        expect(openWindowKind()).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        expect(openWindowKind()).toBe('timer');
      }
    });
  }

  it('повтор после закрытия: окно открыли снова до повтора, ждёт следующего закрытия', async () => {
    stubServer({ settings: timerOn(1) });
    await loadPage();
    find('.fab').click();
    await vi.advanceTimersByTimeAsync(MINUTE);
    pressEscape();
    await vi.advanceTimersByTimeAsync(5_000);
    find('.fab').click();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(openWindowKind()).toBe('chooser');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(openWindowKind()).toBe('chooser');
    pressEscape();
    await vi.advanceTimersByTimeAsync(10_000 - 1);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(openWindowKind()).toBe('timer');
  });

  it('повтор после закрытия окна при уходе', async () => {
    stubServer({
      settings: {
        status: 200,
        body: settingsWith((s) => {
          s.timerPopup = { ...s.timerPopup, enabled: true, minutes: 1 };
          s.exitPopup = { ...s.exitPopup, enabled: true };
        }),
      },
    });
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE - 1000);
    mouseLeavesTop();
    expect(openWindowKind()).toBe('exit');
    await vi.advanceTimersByTimeAsync(5000);
    expect(openWindowKind()).toBe('exit');
    find<HTMLButtonElement>('.close').click();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(openWindowKind()).toBe('timer');
  });

  it('окно по таймеру закрыто: повторно не показывается', async () => {
    stubServer({ settings: timerOn(1) });
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE);
    pressEscape();
    await vi.advanceTimersByTimeAsync(30 * 1000);
    expect(openWindowKind()).toBeNull();
  });

  it('окно выбора держали открытым дольше визита: после закрытия срок от нового визита', async () => {
    stubServer({ settings: timerOn(1) });
    await loadPage();
    find('.fab').click();
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    // Esc это действие: начинается новый визит, срок 1 минута от него.
    pressEscape();
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(openWindowKind()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(openWindowKind()).toBe('timer');
  });
});

describe('tester-task-023: окно при уходе на границах', () => {
  const exitOn = {
    status: 200,
    body: settingsWith((s) => (s.exitPopup = { ...s.exitPopup, enabled: true })),
  };

  for (const [name, offset, shown] of [
    ['за 1 с до 30 минут: тот же визит, окна нет', -1000, false],
    ['ровно 30 минут: новый визит, окно есть', 0, true],
    ['30 минут и 1 с: новый визит, окно есть', 1000, true],
  ] as const) {
    it(`простой ${name}`, async () => {
      stubServer({ settings: exitOn });
      await loadPage();
      mouseLeavesTop();
      pressEscape();
      await vi.advanceTimersByTimeAsync(30 * MINUTE + offset);
      mouseLeavesTop();
      expect(openWindowKind()).toBe(shown ? 'exit' : null);
    });
  }

  it('курсор: clientY 1 нет, 0 есть; уход на элемент страницы (relatedTarget) нет', async () => {
    stubServer({ settings: exitOn });
    await loadPage();
    document.dispatchEvent(new MouseEvent('mouseout', { clientY: 1, relatedTarget: null }));
    expect(openWindowKind()).toBeNull();
    document.dispatchEvent(
      new MouseEvent('mouseout', { clientY: 0, relatedTarget: document.body }),
    );
    expect(openWindowKind()).toBeNull();
    mouseLeavesTop();
    expect(openWindowKind()).toBe('exit');
  });

  it('раз за визит: новая страница того же визита после закрытия окна', async () => {
    stubServer({ settings: exitOn });
    await loadPage();
    mouseLeavesTop();
    pressEscape();
    leavePage();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await loadPage();
    mouseLeavesTop();
    expect(openWindowKind()).toBeNull();
  });

  it('окно при уходе не открывается поверх окна по таймеру', async () => {
    stubServer({
      settings: {
        status: 200,
        body: settingsWith((s) => {
          s.timerPopup = { ...s.timerPopup, enabled: true, minutes: 1 };
          s.exitPopup = { ...s.exitPopup, enabled: true };
        }),
      },
    });
    await loadPage();
    await vi.advanceTimersByTimeAsync(MINUTE);
    mouseLeavesTop();
    expect(openWindowKind()).toBe('timer');
  });

  async function scrollTo(y: number, afterMs: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(afterMs);
    Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
    window.dispatchEvent(new Event('scroll'));
  }

  it('телефон: 599 px нет, 600 px есть', async () => {
    stubPhone(true);
    stubServer({ settings: exitOn });
    await loadPage();
    await scrollTo(3000, 1000);
    await scrollTo(2900, 100);
    await scrollTo(2301, 200);
    expect(openWindowKind()).toBeNull();
    await scrollTo(2300, 10);
    expect(openWindowKind()).toBe('exit');
  });

  it('телефон: скорость ровно 2000 px/с есть, чуть ниже нет', async () => {
    stubPhone(true);
    stubServer({ settings: exitOn });
    await loadPage();
    await scrollTo(3000, 1000);
    await scrollTo(2900, 100);
    // 1000 px за 501 мс: 1996 px/с.
    await scrollTo(1900, 501);
    expect(openWindowKind()).toBeNull();
    leavePage();
    localStorage.clear();

    await loadPage();
    await scrollTo(3000, 1000);
    await scrollTo(2900, 100);
    // 1000 px за 500 мс: ровно 2000 px/с.
    await scrollTo(1900, 500);
    expect(openWindowKind()).toBe('exit');
  });

  it('телефон: второй быстрый рывок вверх в том же визите окно не показывает', async () => {
    stubPhone(true);
    stubServer({ settings: exitOn });
    await loadPage();
    await scrollTo(5000, 1000);
    await scrollTo(4900, 10);
    await scrollTo(4000, 100);
    expect(openWindowKind()).toBe('exit');
    pressEscape();
    await scrollTo(5000, 1000);
    await scrollTo(4900, 10);
    await scrollTo(4000, 100);
    expect(openWindowKind()).toBeNull();
  });

  it('телефон: курсор за верх окно не показывает', async () => {
    stubPhone(true);
    stubServer({ settings: exitOn });
    await loadPage();
    mouseLeavesTop();
    expect(openWindowKind()).toBeNull();
  });

  it('компьютер: быстрая прокрутка вверх окно не показывает', async () => {
    stubServer({ settings: exitOn });
    await loadPage();
    await scrollTo(3000, 1000);
    await scrollTo(2900, 10);
    await scrollTo(1000, 100);
    expect(openWindowKind()).toBeNull();
  });
});

describe('tester-task-023: Метрика', () => {
  async function clickTelegram(): Promise<void> {
    find('.fab').click();
    find('.msg').click();
  }

  it('ym нет на странице: визит без ClientID, переход с кодом', async () => {
    const calls = stubServer();
    const tab = stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(10);
    expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: null });
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  it('ym не функция: молча пропускается', async () => {
    const calls = stubServer();
    vi.stubGlobal('ym', { reachGoal: 1 });
    const tab = stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(10);
    expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: null });
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  it('ym бросает на getClientID и reachGoal: визит без ClientID, переход с кодом', async () => {
    const calls = stubServer();
    vi.stubGlobal('ym', () => {
      throw new Error('Метрика сломана');
    });
    const tab = stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(10);
    expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: null });
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  for (const counter of [null, '', '0', '00', 'abc', '123abc', '1'.repeat(13), '-5']) {
    it(`номер счётчика ${JSON.stringify(counter)}: ym не вызывается вовсе`, async () => {
      const ym = stubMetrika();
      const calls = stubServer({
        settings: {
          status: 200,
          body: { ...(settingsWith() as object), metrikaCounterId: counter },
        },
      });
      stubNewTab();
      await loadPage();
      await clickTelegram();
      await vi.advanceTimersByTimeAsync(10);
      expect(ym).not.toHaveBeenCalled();
      expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: null });
    });
  }

  it('ClientID не пришёл за 1 с: визит уходит ровно через 1 с без него; поздний ответ не ломает', async () => {
    const callbacks: ((id: unknown) => void)[] = [];
    vi.stubGlobal('ym', (_counter: number, method: string, callback: unknown) => {
      if (method === 'getClientID' && typeof callback === 'function') {
        callbacks.push((id) => callback(id));
      }
    });
    const calls = stubServer();
    const tab = stubNewTab();
    await loadPage();
    await vi.advanceTimersByTimeAsync(5000);
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(999);
    expect(visitsOf(calls)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: null });
    await vi.advanceTimersByTimeAsync(10);
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
    // Метрика ответила поздно: ничего не происходит.
    for (const callback of callbacks) {
      callback('1712345678901234567');
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(visitsOf(calls).length).toBe(1);
  });

  it('ClientID пришёл за 999 мс: используется', async () => {
    vi.stubGlobal('ym', (_counter: number, method: string, callback: unknown) => {
      if (method === 'getClientID' && typeof callback === 'function') {
        setTimeout(() => callback('1712345678901234567'), 999);
      }
    });
    const calls = stubServer();
    stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(1500);
    expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: '1712345678901234567' });
  });

  it('Метрика появилась после загрузки страницы: ClientID спрашивается при клике', async () => {
    const calls = stubServer();
    stubNewTab();
    await loadPage();
    stubMetrika('42');
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(10);
    expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: '42' });
  });

  for (const id of [12345, null, '', 'abc', '<script>', '1'.repeat(41)]) {
    it(`ClientID неверного вида ${JSON.stringify(id)}: визит без него`, async () => {
      vi.stubGlobal('ym', (_counter: number, method: string, callback: unknown) => {
        if (method === 'getClientID' && typeof callback === 'function') {
          callback(id);
        }
      });
      const calls = stubServer();
      stubNewTab();
      await loadPage();
      await clickTelegram();
      await vi.advanceTimersByTimeAsync(10);
      expect(visitsOf(calls)[0]?.body).toMatchObject({ clientId: null });
    });
  }

  it('цели открытия и клика идут с номером счётчика числом', async () => {
    const ym = stubMetrika();
    stubServer();
    stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(10);
    expect(goalsSent(ym)).toEqual(['bh_widget_open', 'bh_click_telegram']);
    for (const args of ym.mock.calls) {
      expect(args[0]).toBe(Number(COUNTER));
    }
  });
});

describe('tester-task-023: код визита и переход к боту', () => {
  async function clickTelegram(): Promise<void> {
    find('.fab').click();
    find('.msg').click();
  }

  it('сервер ответил за 2,999 с: ссылка с кодом', async () => {
    serverWithSlowVisit(2999);
    stubMetrika();
    const tab = stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(2999);
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  it('сервер не ответил за 3 с: ровно через 3 с переход без кода, поздний ответ не мешает', async () => {
    serverWithSlowVisit(3001);
    stubMetrika();
    const tab = stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(2999);
    expect(tab.location.href).toBe('about:blank');
    await vi.advanceTimersByTimeAsync(1);
    expect(tab.location.href).toBe('https://t.me/shop_bot');
    await vi.advanceTimersByTimeAsync(5000);
    expect(tab.location.href).toBe('https://t.me/shop_bot');
  });

  for (const status of [400, 404, 429, 500]) {
    it(`сервер визитов ответил ${status}: переход без кода`, async () => {
      stubServer({ visits: { status, body: { error: 'x', code: VISIT_CODE } } });
      const tab = stubNewTab();
      await loadPage();
      await clickTelegram();
      await vi.advanceTimersByTimeAsync(5000);
      expect(tab.location.href).toBe('https://t.me/shop_bot');
    });
  }

  it('ответ визита не JSON: переход без кода', async () => {
    stubFetch((url) => {
      if (url.endsWith('/settings')) {
        return Promise.resolve(json(200, settingsWith()));
      }
      return Promise.resolve(new Response('<html>', { status: 201 }));
    });
    const tab = stubNewTab();
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(5000);
    expect(tab.location.href).toBe('https://t.me/shop_bot');
  });

  it('вкладку заблокировали (window.open вернул null): переход в той же вкладке', async () => {
    stubServer();
    vi.stubGlobal('open', () => null);
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(5000);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  it('window.open бросает исключение: переход в той же вкладке', async () => {
    stubServer();
    vi.stubGlobal('open', () => {
      throw new Error('blocked');
    });
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    await loadPage();
    await clickTelegram();
    await vi.advanceTimersByTimeAsync(5000);
    expect(assign).toHaveBeenCalledWith(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  it('вкладка открыта синхронно в клике и сразу без opener', async () => {
    serverWithSlowVisit(2000);
    const tab = stubNewTab();
    await loadPage();
    find('.fab').click();
    find('.msg').click();
    // Ещё до ответа сервера: вкладка уже есть, ссылки на сайт у неё нет.
    expect(window.open).toHaveBeenCalledWith('', '_blank');
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe('about:blank');
    await vi.advanceTimersByTimeAsync(2000);
    expect(tab.location.href).toBe(`https://t.me/shop_bot?start=v_${VISIT_CODE}`);
  });

  it('посетитель закрыл пустую вкладку, пока ждал: сайт не уводится, вкладка не трогается', async () => {
    serverWithSlowVisit(2000);
    const tab = stubNewTab();
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    await loadPage();
    await clickTelegram();
    tab.closed = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(assign).not.toHaveBeenCalled();
    expect(tab.location.href).toBe('about:blank');
  });

  it('после клика по мессенджеру окно закрыто: второго клика по нему быть не может', async () => {
    const calls = stubServer();
    stubNewTab();
    await loadPage();
    await clickTelegram();
    expect(shadow().querySelector('.msg')).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    expect(visitsOf(calls).length).toBe(1);
    expect(window.open).toHaveBeenCalledTimes(1);
  });
});
