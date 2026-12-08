import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API, settingsWith, SITE_KEY } from './helpers.ts';

// TASK-023, tester: точка входа скрипта (src/main.ts) на странице сайта.
// Нет document.currentScript, нет data-site-key, ключ неверного вида, fetch бросает:
// страница работает, исключений и сообщений в консоли нет.

type Call = { url: string; init: RequestInit };

let calls: Call[] = [];
let consoleCalls: unknown[][] = [];
let pageErrors: unknown[] = [];
const onPageError = (event: Event) => pageErrors.push(event);

function addScript(src: string, siteKey: string | null): void {
  const script = document.createElement('script');
  // Тег только для чтения атрибутов: тип, который браузер не выполняет.
  script.type = 'text/plain';
  script.src = src;
  if (siteKey !== null) {
    script.setAttribute('data-site-key', siteKey);
  }
  document.body.append(script);
}

function stubFetch(handler?: () => never): void {
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (handler) {
      handler();
    }
    if (url.endsWith('/settings')) {
      return Promise.resolve(new Response(JSON.stringify(settingsWith()), { status: 200 }));
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
}

// Загрузка скрипта виджета: модуль выполняется заново, как на новой странице.
// document.currentScript при динамическом импорте null: проверяется запасной путь.
async function runScript(): Promise<void> {
  vi.resetModules();
  await import('../src/main.ts');
  await new Promise((resolve) => setTimeout(resolve, 50));
}

beforeEach(() => {
  calls = [];
  consoleCalls = [];
  pageErrors = [];
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query }));
  for (const method of ['error', 'warn', 'log', 'info'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleCalls.push([method, ...args]);
    });
  }
  window.addEventListener('error', onPageError);
  window.addEventListener('unhandledrejection', onPageError);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.removeEventListener('error', onPageError);
  window.removeEventListener('unhandledrejection', onPageError);
  document.head.replaceChildren();
  document.body.replaceChildren();
  expect(consoleCalls).toEqual([]);
  expect(pageErrors).toEqual([]);
});

describe('tester-task-023: запуск скрипта', () => {
  it('нет document.currentScript: тег найден запасным путём, виджет показан', async () => {
    expect(document.currentScript).toBeNull();
    stubFetch();
    addScript(`${API}/api/widget.js`, SITE_KEY);
    await runScript();
    // Под нагрузкой запуск может занять дольше паузы runScript: ждём результата.
    await vi.waitFor(() => expect(document.querySelector('[data-bh-widget]')).not.toBeNull());
    expect(calls.map((call) => call.url)).toEqual([
      `${API}/api/widget/${SITE_KEY}/load`,
      `${API}/api/widget/${SITE_KEY}/settings`,
    ]);
  });

  it('нет data-site-key: ни одного запроса, виджета нет', async () => {
    stubFetch();
    addScript(`${API}/api/widget.js`, null);
    await runScript();
    expect(calls).toEqual([]);
    expect(document.querySelector('[data-bh-widget]')).toBeNull();
  });

  for (const key of [
    '',
    'short',
    `${SITE_KEY}x`,
    SITE_KEY.slice(1),
    `${SITE_KEY.slice(1)}"`,
    `${SITE_KEY.slice(1)}/`,
    `${SITE_KEY.slice(2)}..`,
    ` ${SITE_KEY}`,
    `${SITE_KEY.slice(1)}ё`,
  ]) {
    it(`ключ неверного вида ${JSON.stringify(key)}: ни одного запроса`, async () => {
      stubFetch();
      addScript(`${API}/api/widget.js`, key);
      await runScript();
      expect(calls).toEqual([]);
      expect(document.querySelector('[data-bh-widget]')).toBeNull();
    });
  }

  it('тег с ключом, но адрес не /api/widget.js: не считается своим', async () => {
    stubFetch();
    addScript(`${API}/other.js`, SITE_KEY);
    await runScript();
    expect(calls).toEqual([]);
  });

  it('тега нет вовсе: тихо', async () => {
    stubFetch();
    await runScript();
    expect(calls).toEqual([]);
  });

  it('document.currentScript бросает при чтении: тихо', async () => {
    stubFetch();
    addScript(`${API}/api/widget.js`, SITE_KEY);
    Object.defineProperty(document, 'currentScript', {
      configurable: true,
      get() {
        throw new Error('нет доступа');
      },
    });
    try {
      await runScript();
    } finally {
      Reflect.deleteProperty(document, 'currentScript');
    }
    expect(calls).toEqual([]);
  });

  it('fetch бросает синхронно (нет fetch, запрет политики): тихо, виджета нет', async () => {
    stubFetch(() => {
      throw new TypeError('fetch запрещён');
    });
    addScript(`${API}/api/widget.js`, SITE_KEY);
    await runScript();
    expect(calls.length).toBe(1);
    expect(document.querySelector('[data-bh-widget]')).toBeNull();
  });

  it('fetch нет вовсе: тихо', async () => {
    vi.stubGlobal('fetch', undefined);
    addScript(`${API}/api/widget.js`, SITE_KEY);
    await runScript();
    expect(document.querySelector('[data-bh-widget]')).toBeNull();
  });

  it('скрипт не пишет глобальных переменных в window', async () => {
    stubFetch();
    addScript(`${API}/api/widget.js`, SITE_KEY);
    const before = new Set(Object.keys(window));
    await runScript();
    const added = Object.keys(window).filter((key) => !before.has(key));
    expect(added).toEqual([]);
  });
});
